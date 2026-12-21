// Leitor para o Apps Script V8. Usa só cabeçalhos e data do Gmail (format: metadata).
function elevenRead(message, sender, recipient) {
  const all = message?.payload?.headers;
  if (!Array.isArray(all) || all.length > 60 ||
      all.some(h => typeof h?.name !== 'string' || typeof h.value !== 'string' || h.value.length > 16384) ||
      typeof sender !== 'string' || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(sender) ||
      typeof recipient !== 'string' || !recipient.trim() || recipient.length > 100 || /[\r\n]/.test(recipient) ||
      !/^\d{12,13}$/.test(String(message.internalDate)) ||
      (message.labelIds && (!Array.isArray(message.labelIds) ||
        message.labelIds.some(x => ['SPAM','TRASH','DRAFT','SENT'].includes(x))))) return null;

  function headers(key) {
    return all.filter(h => h.name.toLowerCase() === key)
      .map(h => h.value.replace(/\r?\n[ \t]+/g, ' ').trim());
  }
  const forward = ['resent-from','resent-to','x-forwarded-to','x-forwarded-for','in-reply-to','references','list-id'];
  const from = headers('from'), ids = headers('message-id'), subjects = headers('subject');
  if (from.length !== 1 || ids.length !== 1 || subjects.length !== 1 || forward.some(key => headers(key).length) ||
      !/^<[^<>\s@]+@[^<>\s@]+>$/.test(ids[0]) || ids[0].length > 500) return null;
  const mailbox = from[0].match(/^(?:[^<>,@\r\n]*<([^<>]+)>|([^<>,\s]+))$/);
  if (!mailbox || (mailbox[1] || mailbox[2]).toLowerCase() !== sender.toLowerCase()) return null;

  // O Gmail coloca seu Authentication-Results antes de eventuais cabeçalhos
  // trazidos pela mensagem. Nunca recorrer aos seguintes se o primeiro falhar.
  const domain = sender.toLowerCase().split('@')[1];
  const auth = (headers('authentication-results')[0] || '').toLowerCase().split(';').map(x => x.trim());
  if (auth.shift() !== 'mx.google.com') return null;
  const aligned = auth.some(x => {
    if (!/^dkim=pass\s/.test(x)) return false;
    const signature = x.match(/\sheader\.(?:i=[^@\s]*@|d=)([a-z0-9.-]+)(?:\s|$)/);
    if (!signature) return false;
    const signer = signature[1];
    return signer === domain || signer.endsWith('.' + domain) ||
      (signer.includes('.') && domain.endsWith('.' + signer));
  });
  if (!aligned || !auth.some(x => /^dmarc=pass\s/.test(x) && x.split(/\s+/).includes('header.from=' + domain))) return null;

  // O beneficiário é texto literal. Só aceitamos o aviso positivo integral
  // com centavos em USD. Nenhum conteúdo do e-mail vira código ou expressão.
  const prefix = recipient.trim().replace(/[ \t]+/g, ' ').toLowerCase() + ' received ';
  const subject = subjects[0].replace(/[ \t]+/g, ' ');
  if (!subject.toLowerCase().startsWith(prefix)) return null;
  const match = subject.slice(prefix.length).match(/^\$(0|[1-9][0-9]{0,6}|[1-9][0-9]{0,2}(?:,[0-9]{3}){1,2})\.([0-9]{2}) from ELEVENN ([a-z0-9][a-z0-9._ -]{0,63})$/i);
  if (!match) return null;
  const alias = match[3].toUpperCase();
  const cents = Number(match[1].replace(/,/g, '')) * 100 + Number(match[2]);
  if (!cents || cents > 999999999 || !/[A-Z0-9]$/.test(alias) ||
      /\b(?:CANCELLED|CANCELED|REFUNDED|REFUND|REVERSED|REVERSAL|PENDING|FAILED|UNSUCCESSFUL|DECLINED|RETURNED|CHARGEBACK|SCHEDULED|ON ITS WAY)\b/.test(alias)) return null;

  // A data é de chegada ao Gmail, não de competência ou de emissão.
  const paid = Utilities.formatDate(new Date(Number(message.internalDate)), 'America/Asuncion', 'yyyy-MM-dd');
  const ref = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, ids[0], Utilities.Charset.UTF_8)
    .map(n => ('0' + (n & 255).toString(16)).slice(-2)).join('');
  return {alias, cents, paid, ref};
}
