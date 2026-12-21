import {photoEvidence} from './photo-evidence.mjs';
import * as scheduleModule from '../../../js/installment-schedule.js';
import * as categoryModule from '../../../js/transaction-categories.js';
const schedule=scheduleModule.default||globalThis.InstallmentSchedule;
const categoriesApi=categoryModule.default||globalThis.TransactionCategories;
const fold=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
const c6=s=>['c6','c6 bank','banco c6'].includes(fold(s));
const cents=x=>Math.round(x*100);
const validDate=d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
const dayMonth=r=>String(r.month).padStart(2,'0')+'-'+String(r.day).padStart(2,'0');
const diffMonths=(end,begin)=>(+end.slice(0,4)- +begin.slice(0,4))*12+(+end.slice(5,7)- +begin.slice(5,7));

// Require an independent grand total and a full partition into card subtotals.
// A prior bill payment is a receipt and never reduces this month's purchases.
function reconciledTotals(pages,rows){
 const totals=[],parts=[];
 for(const page of pages){
  for(const excluded of page.result.excluded){
   const label=fold(excluded.descricao+' '+excluded.explicacao);
   const values=[...label.matchAll(/r\$\s*(\d{1,3}(?:\.\d{3})*|\d+),(\d{2})(?!\d)/g)];
   if(values.length!==1)return null;
   const amount=Number(values[0][1].replaceAll('.','')+values[0][2]);
   if(!Number.isSafeInteger(amount)||amount<=0)return null;
   if(/\bsubtotal\b/.test(label))parts.push(amount);
   else if(/fatura|valor a pagar/.test(label))totals.push(amount);
   else return null;
  }
 }
 const expenses=rows.filter(r=>r.item.tipo==='despesa');
 const sum=expenses.reduce((a,r)=>a+cents(r.item.valor),0);
 if(!totals.length||!parts.length||!Number.isSafeInteger(sum)||totals.some(x=>x!==sum))return null;
 let index=0;
 for(const part of parts){
  let acc=0;
  while(index<expenses.length&&acc<part)acc+=cents(expenses[index++].item.valor);
  if(acc!==part)return null;
 }
 return index===expenses.length?{expenses:expenses.length,subtotals:parts.length}:null;
}

// The upload date is deliberately not used to infer the year. Several distinct
// installments in the same authenticated folder must identify one C6 cycle.
function findCycle(rows,existing){
 const cycles=new Set(),anchors=new Set();
 for(const row of rows){
  const item=row.item;
  if(!item.parcela)continue;
  const matched=existing.filter(t=>t.installment===item.parcela&&t.type===item.tipo&&t.currency===item.moeda&&
    t.amount===item.valor&&fold(t.desc)===fold(item.descricao)&&validDate(t.purchaseDate)&&t.purchaseDate.slice(5)===dayMonth(row));
  if(!matched.length)continue;
  if(matched.length!==1||!c6(matched[0].account))return null;
  const t=matched[0];
  if(!validDate(t.billClosingDate)||!validDate(t.billDueDate)||t.billDueDate<t.billClosingDate||
    t.advance?.paidDate||!t.id)return null;
  cycles.add(t.billClosingDate+'|'+t.billDueDate);
  anchors.add(t.id);
 }
 if(cycles.size!==1||anchors.size<3)return null;
 const [closing,due]=[...cycles][0].split('|');
 return {closing,due,anchorCount:anchors.size};
}

function dateInCycle(row,closing){
 const part=Number(row.item.parcela?.split('/')[0]||1);
 const year=+closing.slice(0,4);
 const possibilities=[];
 for(let offset=0;offset<=Math.ceil(part/12)+1;offset++){
  const date=String(year-offset)+'-'+dayMonth(row);
  const months=diffMonths(closing,date);
  if(!validDate(date)||date>closing||months<part-1||months>part)continue;
  if(!row.item.parcela&&(Date.parse(closing)-Date.parse(date)>45*86400000))continue;
  possibilities.push(date);
 }
 return possibilities.length===1?possibilities[0]:null;
}

export function planPhotoStatement({pages,existing,categories=[]}){
 const reject=reason=>({reason});
 const rows=photoEvidence(pages);
 if(!rows?.length||rows.length>500||!Array.isArray(existing))return reject('evidence');
 const totals=reconciledTotals(pages,rows);
 if(!totals)return reject('subtotals');
 const cycle=findCycle(rows,existing);
 if(!cycle)return reject('cycle');
 const {closing,due}=cycle;
 const history=categoriesApi.buildHistory(existing);
 const transactions=[],matched=[],sources=[],series=[],used=new Set();
 let rounding=0;
 const add=(tx,row)=>{transactions.push(tx);sources.push(row?{hash:row.page.sha256,index:row.index}:null);};
 for(const row of rows){
  const {item,page}=row;
  if((item.instituicao&&!c6(item.instituicao))||(page.result.cartao&&!c6(page.result.cartao)))return reject('account');
  const date=dateInCycle(row,closing);
  if(!date)return reject('calendar');
  const payment=item.tipo==='receita';
  const category=categoriesApi.classify(item,{categories,preferred:page.context.photoCategory,suggested:item.categoria,history});
  const tx={date,desc:item.descricao.trim(),currency:item.moeda,amount:item.valor,type:item.tipo,
   account:'C6',category,installment:item.parcela||null,c6Section:payment?'card_payment':'card',
   ...(payment?{creditKind:'card_payment'}:{}),sourcePage:page.context.pageStart,sourceEvidence:item.evidencia,
   billClosingDate:closing,billDueDate:due,billDateObserved:false};
  const related=existing.filter(t=>t.currency===tx.currency&&t.type===tx.type&&
   (t.installment||null)===tx.installment&&fold(t.desc)===fold(tx.desc)&&(t.purchaseDate||t.date)===date&&
   (c6(t.account)||!t.account));
  const matches=related.filter(t=>Math.abs(cents(t.amount)-cents(tx.amount))<=(tx.installment?1:0));
  if(matches.length){
   const saved=matches[0];
   if(matches.length!==1||!saved.id||!c6(saved.account)||used.has(saved.id)||saved.advance?.paidDate||
      (saved.billClosingDate&&saved.billClosingDate.slice(0,7)!==closing.slice(0,7)))return reject('ambiguous');
   if(saved.amount!==tx.amount){
    if(!tx.installment||saved.billDateObserved!==false||!saved.seriesKey||!saved.billClosingDate)return reject('amount');
    rounding++;
   }
   matched.push(saved.id);used.add(saved.id);continue;
  }
  // If the printed suffix was cropped, the number may corroborate an existing
  // installment, but must never create a new series on its own.
  if(tx.installment&&(related.length||!(/parcela \d+ de \d+$/i.test(item.evidencia.trim().replace(/\s+/g,' ')))))return reject('series');
  if(tx.installment)series.push({...tx,sourceDocumentId:page.document_id,closingDate:closing,dueDate:due,row});
  else add(tx,row);
 }
 for(const group of schedule.plan(series,existing)){
  if(group.needsReview||group.installments.some(s=>s.ambiguous))return reject('series');
  const {row,sourceDocumentId,closingDate,dueDate,...base}=group.line;
  if(group.lines.length!==1)return reject('repeated_series');
  for(const slot of group.installments){
   if(slot.matchedId){
    if(slot.printed)return reject('ambiguous');
    continue;
   }
   add({...base,date:slot.date,purchaseDate:base.date,seriesKey:group.seriesKey,groupId:group.groupId,
    installment:slot.number+'/'+group.installments.length,billClosingDate:slot.billClosingDate,
    billDueDate:slot.billDueDate,billDateObserved:false},slot.printed?row:null);
  }
 }
 if(matched.length+sources.filter(Boolean).length!==rows.length||transactions.length>10000)return reject('coverage');
 return {transactions,matched,sources,rows:rows.length,fragments:(pages.length-1)*2,rounding,
  anchors:cycle.anchorCount,expenses:totals.expenses,subtotals:totals.subtotals};
}
