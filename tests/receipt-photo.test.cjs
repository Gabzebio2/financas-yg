const test = require('node:test');
const assert = require('node:assert/strict');
const {photoPlan} = require('../server/receipt-photo.cjs');
const row = {data:'2026-10-24',descricao:'Café',valor:8.78,moeda:'USD',tipo:'despesa',categoria:'Alimentação',
  instituicao:'Ether.fi',referencia:'',evidencia:'USD debitado',revisar:[],cashback:{valor:0.08,moeda:'USD'}};
const plan = (items,changes={}) => photoPlan({itens:items,expectedCount:items.length,excluded:[],coverage:{complete:true},...changes},{pageStart:1},['Alimentação']);
test('foto projeta o débito original e mantém cashback separado em duas compras iguais',()=>{
  const got=plan([row,row]); assert.equal(got.entries.length,2);
  for(const {tx} of got.entries){assert.equal(tx.amount,8.78);assert.equal(tx.currency,'USD');assert.equal(tx.account,'Ether.fi');assert.equal(tx.category,'Alimentação');assert.deepEqual(tx.cashback,{amount:0.08,currency:'USD'});}
});
test('somente a linha sem moeda fica pendente; data ausente usa vizinhas da própria foto',()=>{
  const got=plan([row,{...row,data:'',moeda:''},{...row,data:''},{...row,data:'2026-10-27'}]);
  assert(!got.entries[1].tx);assert.equal(got.entries[2].tx.date,'2026-10-26');assert.equal(got.entries[2].tx.dateEstimated,true);
  assert(!plan([{...row,data:''}]).entries[0].tx);
});
test('foto cuja contagem não fecha ou que contém só exclusões nunca cria um gasto fictício',()=>{
  assert(!plan([row],{expectedCount:2}).entries[0].tx);
  assert.deepEqual(plan([],{expectedCount:1,excluded:[{motivo:'cashback',operacao:true}]}),{entries:[],excluded:1});
});
test('foto mantém para revisão apenas linhas com valores, cashback ou parcelas inválidos',()=>{
  const invalid=[
    {valor:1.123,moeda:'BRL'},{valor:1.2,moeda:'PYG'},{valor:0.0000001,moeda:'USDT'},
    {valor:Number.MAX_SAFE_INTEGER,moeda:'USD'},{cashback:{valor:0.123,moeda:'BRL'}},
    {parcela:'0/2'},{parcela:'5/2'},{parcela:'1/1'},{invalid:true}
  ];
  const {entries}=plan([row,...invalid.map(change=>({...row,...change})),{...row,valor:0.000001,moeda:'USDC',parcela:'2/3'}],{verified:false});
  assert.equal(entries[0].tx.amount,8.78);
  assert.equal(entries.at(-1).tx.amount,0.000001);
  assert.equal(entries.at(-1).tx.installment,'2/3');
  for (const entry of entries.slice(1,-1)) {
    assert.equal(entry.tx,undefined);
    assert.ok(entry.reason);
  }
});
test('aviso sobre os valores da página suspende a inclusão, aviso só de categoria não',()=>{
  for(const warning of ['Dúvida sobre o valor total','Categoria e moeda incertas']){
    const {entries}=plan([row,row],{verified:false,partial:false,avisos:[warning]});
    assert.ok(entries.every(entry=>!entry.tx && entry.reason));
  }
  assert.equal(plan([row],{avisos:['Categoria incerta']}).entries[0].tx.amount,8.78);
});
test('foto usa a finalidade ou a categoria escolhida no envio e preserva dúvidas sobre o valor',()=>{
  const item={...row,descricao:'Ferrex',categoria:'Lazer',revisar:['Categoria incerta']};
  const result={itens:[item],excluded:[],coverage:{complete:true}};
  const categories=['Lazer','Essencial','Outros'];
  assert.equal(photoPlan(result,{pageStart:1},categories).entries[0].tx.category,'Essencial');
  assert.equal(photoPlan(result,{pageStart:1,photoCategory:'Lazer'},categories).entries[0].tx.category,'Lazer');
  item.revisar=['Valor e categoria incertos'];
  assert.equal(photoPlan(result,{pageStart:1,photoCategory:'Lazer'},categories).entries[0].tx,undefined);
});
