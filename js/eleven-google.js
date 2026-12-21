// Google Apps Script V8, em um projeto privado do dono do Gmail.
// O acesso gmail.metadata não permite ler corpo ou anexos.
const YG_LABEL = 'Eleven-Repasses';
const YG_FROM = 'hello@mercury.com';
const YG_URL = 'https://mhgagjhwsjjjwwvopjgu.supabase.co/rest/v1/rpc/eleven_email_receive';
const YG_PUBLIC = 'sb_publishable_fB3B_MW3VgJBcJpUbN1wvg_1Glbr2r5';
const YG_HEADERS = ['Subject','From','Message-ID','Authentication-Results','Resent-From','Resent-To',
                    'X-Forwarded-To','X-Forwarded-For','In-Reply-To','References','List-Id'];

function ygFetch_(key, next, items) {
  const r = UrlFetchApp.fetch(YG_URL, {
    method: 'post', contentType: 'application/json', headers: {apikey: YG_PUBLIC},
    muteHttpExceptions: true, followRedirects: false, validateHttpsCertificates: true,
    payload: JSON.stringify({p_key:key, p_next:next, p_items:items})
  });
  if (r.getResponseCode() !== 200) throw Error('Falha de conexão. O processamento será retomado sem repetir os créditos.');
  return r.getContentText().trim() === '"ok"';
}

function ygConfig_() {
  const settings = PropertiesService.getScriptProperties();
  const recipient = (settings.getProperty('BENEFICIARIO') || '').trim();
  if (!recipient) throw Error('Preencha BENEFICIARIO nas propriedades do script com o nome exato antes de received.');
  const labels = Gmail.Users.Labels.list('me', {fields:'labels(id,name,type)'}).labels || [];
  const label = labels.find(x => x.type === 'user' && x.name === YG_LABEL);
  if (!label) throw Error('Crie o marcador Eleven-Repasses no Gmail e aplique o filtro da Mercury.');
  return {label:label.id, recipient};
}

function ygIds_(cfg) {
  let page, ids = new Set();
  do {
    const params = {labelIds:[cfg.label],includeSpamTrash:false,maxResults:500,fields:'messages(id),nextPageToken'};
    if (page) params.pageToken = page;
    const data = Gmail.Users.Messages.list('me', params);
    for (const m of data.messages || []) ids.add(m.id);
    page = data.nextPageToken;
    if (ids.size > 10000) throw Error('Há mais de 10 mil mensagens no marcador. Use apenas os avisos de repasse recentes.');
  } while (page);
  return [...ids];
}

function ygMessage_(cfg, id) {
  const m = Gmail.Users.Messages.get('me',id,{format:'metadata',metadataHeaders:YG_HEADERS,
    fields:'internalDate,labelIds,payload(headers(name,value))'});
  if (!m.labelIds?.includes(cfg.label)) return null;
  return m;
}

function testarLeitura() {
  const cfg = ygConfig_();
  const sample = ygIds_(cfg).slice(0,20);
  const count = sample.filter(id => elevenRead(ygMessage_(cfg,id),YG_FROM,cfg.recipient)).length;
  if (!count) throw Error('Nenhum aviso compatível no teste. Confira o marcador, o beneficiário, o remetente e a autenticação da Mercury. Nenhum dado enviado.');
  console.log('Avisos reconhecidos no teste local: ' + count + ' de ' + sample.length + '. Nenhum dado enviado.');
}

function ygDigest_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,s,Utilities.Charset.UTF_8)
    .map(b => (b & 255).toString(16).padStart(2,'0')).join('');
}

function ygLock_(work) {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(10000)) throw Error('Já existe uma execução em andamento.');
  try { return work(PropertiesService.getUserProperties()); }
  finally { lock.releaseLock(); }
}

function ygStop_() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'sincronizarRepasses')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function instalar() {
  ygLock_(props => {
    const settings = PropertiesService.getScriptProperties();
    const code = (settings.getProperty('CODIGO') || '').trim();
    if (!/^[0-9a-f]{64}$/.test(code)) throw Error('Gere um código no painel da Eleven. Salve em CODIGO nas propriedades do script.');
    testarLeitura();
    const cfg = ygConfig_();
    // A chave fica nas propriedades privadas. Se a resposta da ativação se perder,
    // a nova tentativa verifica a MESMA chave antes de substituir a anterior.
    const pending = props.getProperty('ygPending');
    const attempt = pending && JSON.parse(pending);
    const pair = attempt && attempt.hash === ygDigest_(code) ? attempt :
      {hash:ygDigest_(code),key:ygDigest_(Utilities.getUuid()+Utilities.getUuid()),since:Date.now()};
    props.setProperty('ygPending',JSON.stringify(pair));
    if (!ygFetch_(code,ygDigest_(pair.key),[]) && !ygFetch_(pair.key,null,[])) {
      throw Error('Código expirado ou inválido. Gere outro no painel e confira a pasta.');
    }
    props.setProperty('ygSession',JSON.stringify({key:pair.key,since:pair.since,label:cfg.label,recipient:cfg.recipient}));
    ygStop_();
    ScriptApp.newTrigger('sincronizarRepasses').timeBased().everyHours(1).create();
    props.deleteProperty('ygPending');
    settings.deleteProperty('CODIGO');
    console.log('Ativado. Somente avisos novos serão enviados a cada hora.');
  });
}

// Os IDs já processados permanecem no próprio projeto Google. Sem marcação
// de leitura no Gmail. Falhas antes do aceite permitem reenvio idempotente.
function sincronizarRepasses() {
  ygLock_(props => {
    const session = JSON.parse(props.getProperty('ygSession') || 'null');
    if (!session) throw Error('Instale a conexão primeiro.');
    const cfg = ygConfig_();
    if (cfg.label !== session.label || cfg.recipient !== session.recipient)
      throw Error('O filtro ou o beneficiário mudou. Confira a configuração antes de continuar.');
    const ids = ygIds_(cfg);
    const stored = props.getProperties();
    const known = new Set(Object.keys(stored).filter(k => /^ygIds\d+$/.test(k)).flatMap(k => stored[k].split(',')));
    const seen = ids.filter(id => known.has(id));
    // Um marcador com muitas mensagens antigas é percorrido aos poucos.
    const fresh = ids.filter(id => !known.has(id)).slice(0,100);
    const credits = [], retry = new Set();
    let rejected = 0;
    for (const id of fresh) {
      const m = ygMessage_(cfg,id);
      if (!m) continue;
      if (Number(m.internalDate) >= session.since) {
        const value = elevenRead(m,YG_FROM,cfg.recipient);
        if (value && Date.now() - Number(m.internalDate) <= 45*86400000) credits.push({id,value});
        else rejected++;
      }
      seen.push(id);
    }
    // Uma recusa por conflito não pode prender as outras contas. Só separe
    // o lote se a credencial ainda estiver ativa. Falhas de rede abortam sem
    // mudar a lista local, permitindo a repetição idempotente do lote inteiro.
    function submit(batch,verified) {
      if (ygFetch_(session.key,null,batch.map(x=>x.value))) return;
      if (!batch.length || (!verified && !ygFetch_(session.key,null,[])))
        throw Error('O painel recusou a sincronização. Confira a conexão no app.');
      if (batch.length===1) { retry.add(batch[0].id); return; }
      const half = Math.floor(batch.length/2);
      submit(batch.slice(0,half),true);
      submit(batch.slice(half),true);
    }
    for (let i=0; i<Math.max(1,credits.length); i+=50) submit(credits.slice(i,i+50),false);
    const out = {};
    const accepted = seen.filter(id=>!retry.has(id));
    for (let i=0; i<accepted.length; i+=250) out['ygIds'+i] = accepted.slice(i,i+250).join(',');
    if (Object.keys(out).length) props.setProperties(out);
    Object.keys(stored).filter(k=>/^ygIds\d+$/.test(k) && !(k in out)).forEach(k=>props.deleteProperty(k));
    if (retry.size) throw Error('Créditos recusados: '+retry.size+'. O script tentará de novo. Os demais foram processados.');
    if (rejected) throw Error('Avisos fora do padrão, antigos ou sem autenticação ignorados: '+rejected+'. Os válidos foram processados.');
  });
}

function desinstalar() {
  ygLock_(props => {
    ygStop_();
    Object.keys(props.getProperties()).filter(k=>/^yg(?:Ids\d+|Session|Pending)$/.test(k)).forEach(k=>props.deleteProperty(k));
    PropertiesService.getScriptProperties().deleteProperty('CODIGO');
  });
}
