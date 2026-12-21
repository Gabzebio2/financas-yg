'use strict';
const ImportDates = require('../js/import-dates.js');
const transactionCategories = require('../js/transaction-categories.js');
const {c6AccountFields} = require('../js/installment-schedule.js');
const {financialIssues} = require('./document-reader.cjs');

// The provider's result has already reconciled local/debited currencies and
// removed balances, declined operations, own transfers and isolated cashback.
function photoPlan(result, context, categories) {
  const rows = ImportDates.estimate(result.itens.map((item, index) => ({
    date: item.data, sourceDocumentId: 'photo', order: index
  })));
  const excluded = result.excluded || [];
  const counted = rows.length + excluded.filter(x => x.operacao !== false && x.motivo !== 'resumo').length;
  // A page warning applies to every row. A single uncertain row also sets
  // verified=false, but must not block its independently valid neighbours.
  const pageWarning = (result.avisos || []).some(msg => msg.trim() && !transactionCategories.isCategoryOnlyWarning(msg));
  const incomplete = pageWarning || result.partial || result.coverage?.complete !== true ||
    (!(context.totalPages>1) && result.expectedCount != null && result.expectedCount !== counted);
  const entries = result.itens.map((item, index) => {
    const date = item.grupoSemData ? {date:''} : rows[index];
    const desc = (item.descricao || '').trim();
    const warnings = item.revisar || [];
    const issues = warnings.filter(msg => !transactionCategories.isCategoryOnlyWarning(msg) &&
      !(date.dateEstimated && /data/i.test(msg) && !/moeda|valor|tipo/i.test(msg)));
    issues.push(...financialIssues(item));
    const valid = /^\d{4}-\d{2}-\d{2}$/.test(date.date || '') && date.date.slice(0,4) !== '0000' &&
      Number.isFinite(Date.parse(date.date)) && new Date(date.date).toISOString().slice(0,10) === date.date &&
      desc && !item.invalid;
    if (incomplete || !valid || issues.length) return {name: desc, reason: incomplete ? 'Leitura incompleta' : issues[0] || 'Dados incompletos'};
    const account = item.instituicao || result.cartao || '';
    const suggested = warnings.some(transactionCategories.isCategoryOnlyWarning) ? '' : item.categoria;
    const category = transactionCategories.classify(item, {categories, preferred:context.photoCategory, suggested});
    const tx = {desc, date:date.date, amount:item.valor, currency:item.moeda, type:item.tipo, ...c6AccountFields(account), category,
      referenceId:item.referencia || '', sourceEvidence:item.evidencia || '', sourcePage:context.pageStart,
      installment:item.parcela?.trim() || null, groupId:null, fixed:false, totalValue:null};
    if (date.dateEstimated) Object.assign(tx, {dateEstimated:true, dateEstimate:date.dateEstimate});
    if (item.cashback?.valor > 0)
      tx.cashback = {amount:item.cashback.valor, currency:item.cashback.moeda};
    return {tx};
  });
  if (incomplete && !entries.length) entries.push({reason:'Leitura incompleta'});
  return {entries, excluded:excluded.filter(x=>x.operacao !== false && x.motivo !== 'resumo').length};
}
module.exports = {photoPlan};
