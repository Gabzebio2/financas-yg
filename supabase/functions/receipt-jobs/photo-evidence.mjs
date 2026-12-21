// Recognize only a split BRL statement with a printed DD/MM on every charge.
// The caller must establish the year and reconcile the folder before any write.
const missingPosition = 'Faltou localizar um valor na imagem.';
const missingLast = 'O último movimento visível não está identificado na leitura.';
const dateWarnings = new Set([
  'Ano da operação não visível.', 'Ano não visível.', 'Cabeçalho de data não identificado.'
]);
const text = s => typeof s === 'string' ? s.trim().replace(/\s+/g, ' ') : '';
const fold = s => text(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const exactIssues = (actual, expected) => Array.isArray(actual) && actual.length === expected.length &&
  expected.every(issue => actual.includes(issue));
const onlyDateWarnings = warnings => Array.isArray(warnings) && warnings.every(w => dateWarnings.has(w));

function operation(item) {
  if (!item || item.invalid !== false || item.origemData !== 'linha' || item.grupoSemData !== true ||
      item.data !== '' || item.referencia !== '' || item.moeda !== 'BRL' || !text(item.descricao) ||
      !onlyDateWarnings(item.revisar) || !onlyDateWarnings(item.incertezas) ||
      item.cobranca?.origem !== 'unica_moeda' || item.cobranca.moeda !== 'BRL' ||
      item.cobranca.valor !== item.valor || item.cashback?.valor != null) return null;
  const evidence = text(item.evidencia);
  if (evidence.length > 2000) return null;
  const match = /^(\d{2})\/(\d{2}) (.+?) R\$ (-?)(0|[1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d*),(\d{2})(?: parcela (\d{1,2}) de (\d{1,2}))?$/i.exec(evidence);
  if (!match || fold(match[3]) !== fold(item.descricao) || /R\$|\b\d{2}\/\d{2}\b/i.test(match[3])) return null;
  const day = Number(match[1]), month = Number(match[2]);
  // February 29 still needs to be checked against the actual year by the caller.
  if (!month || month > 12 || !day || day > [31,29,31,30,31,30,31,31,30,31,30,31][month-1]) return null;
  const cents = Number(match[5].replace(/\./g,'') + match[6]);
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents / 100 !== item.valor ||
      Math.round(item.valor * 100) !== cents) return null;
  const payment = fold(item.descricao) === 'inclusao de pagamento';
  if (payment !== (match[4] === '-') || item.tipo !== (payment ? 'receita' : 'despesa')) return null;
  if (item.parcela !== '') {
    const part = typeof item.parcela === 'string' && /^(\d{1,2})\/(\d{1,2})$/.exec(item.parcela);
    if (!part || payment || +part[1] < 1 || +part[2] < 2 || +part[1] > +part[2]) return null;
  }
  if (match[7] && item.parcela !== match[7] + '/' + match[8]) return null;
  return {day, month};
}

function fragment(item, origin) {
  return item?.invalid === true && item.origemData === origin && item.data === '' &&
    item.descricao === '' && item.tipo === '' && item.moeda === '' && item.valor === null &&
    item.posicaoValor === null && item.referencia === '' && item.cobranca?.origem === 'incerta' &&
    item.cobranca.valor === null && !item.cobranca.moeda && item.cashback?.valor == null;
}

function joined(upper, lower) {
  // The upper crop trails off at the next DD/MM. The lower crop starts with
  // the preceding charge's footer. Both neighbouring values must be near the
  // cut and on their respective sides of the midpoint of the 120 px overlap.
  const date = upper.page.result.itens.at(-1), footer = lower.page.result.itens[0];
  if (!fragment(date, 'linha') || !fragment(footer, 'ausente') || date.parcela !== '' ||
      upper.item.posicaoValor < 900 || lower.item.posicaoValor > 100) return false;
  // Convert the two value centres to a single coordinate system. If they
  // nearly coincide, the same charge may have been read on both crops.
  const fromBottom = (1000-upper.item.posicaoValor)*upper.page.context.imageSlice.height/1000;
  const fromTop = lower.item.posicaoValor*lower.page.context.imageSlice.height/1000;
  if (fromBottom + fromTop - 120 < 60) return false;
  const partial = /^(\d{2}\/\d{2})(?:; valor parcialmente cortado na borda inferior)?$/.exec(fold(date.evidencia));
  if (!partial || partial[1] !== text(lower.item.evidencia).slice(0,5)) return false;
  const last = fold(upper.page.result.visualAudit.last);
  if (last && last !== 'descricao nao visivel; operacao iniciada por ' + partial[1]) return false;
  const card = /^cartao final \d{4}(?:; parcela (\d{1,2}) de (\d{1,2})|; lancamento cortado na borda superior)?$/.exec(fold(footer.evidencia));
  if (!card) return false;
  const part = card[1] ? card[1] + '/' + card[2] : '';
  return footer.parcela === part && (!part || upper.item.parcela === part);
}

function pageMatches(page, i, count) {
  const context = page?.context, slice = context?.imageSlice;
  if (page?.media_type !== 'image/jpeg' || page.page_index !== i || context?.photoAuto !== true ||
      context.pageStart !== i+1 || context.pageEnd !== i+1 || context.totalPages !== count ||
      !Number.isInteger(slice?.height) || slice.height <= 120 || slice.height > 3200 ||
      slice.before !== (i ? 60 : 0) || slice.after !== (i+1 < count ? 60 : 0)) return false;
  const result = page.result, audit = result?.visualAudit, items = result?.itens;
  const expected = i+1 < count ? [missingPosition,missingLast] : [missingPosition];
  if (!Array.isArray(items) || items.length > 500 || items.length <= (i ? 1 : 0) + (i+1 < count ? 1 : 0) ||
      JSON.stringify(page.first_result?.itens) !== JSON.stringify(items) ||
      result.reviewMode !== 'compared' || result.visualContext?.lastHeading != null ||
      result.ledger?.missing?.length || result.ledger?.duplicates?.length ||
      !Array.isArray(result.photoPlan?.entries) || result.photoPlan.entries.length !== items.length ||
      result.photoPlan.entries.some(entry => !entry || entry.tx != null) ||
      !Array.isArray(result.excluded) || result.excluded.some(e => e?.motivo !== 'resumo' || e.operacao !== false) ||
      audit?.visibleCount !== items.length || typeof audit.last !== 'string' ||
      !exactIssues(audit.issues,expected) || !exactIssues(result.avisos,expected)) return false;
  return i+1 < count || fold(audit.last) === fold(items.at(-1)?.descricao);
}

export function photoEvidence(pages) {
  if (!Array.isArray(pages) || pages.length < 2 || pages.length > 120 || !text(pages[0]?.document_id)) return null;
  const rows = [];
  for (let i=0; i<pages.length; i++) {
    const page = pages[i];
    if (page?.document_id !== pages[0].document_id || page.job_id !== pages[0].job_id ||
        !pageMatches(page,i,pages.length)) return null;
    const {height,before,after} = page.context.imageSlice;
    const items = page.result.itens;
    let previous = -1;
    // Retain literal row positions, including the index offset from the footer.
    const start = before ? 1 : 0, end = items.length - (after ? 1 : 0);
    for (let index=start; index<end; index++) {
      const item = items[index], date = operation(item), y = item?.posicaoValor;
      if (!date || !Number.isInteger(y) || y <= previous || y > 1000 ||
          y*height < before*1000 || after && y*height >= (height-after)*1000) return null;
      const row = {item,page,...date,index};
      if (index === start && i && !joined(rows.at(-1),row)) return null;
      rows.push(row);
      previous = y;
    }
  }
  if (rows.length > 10000 || pages.some(p => p.result.expectedCount != null && p.result.expectedCount !== rows.length)) return null;
  return rows;
}
