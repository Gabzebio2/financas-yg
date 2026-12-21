'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {visualReading} = require('../server/image-groups.cjs');
const {normalize} = require('../server/document-reader.cjs');
const {photoPlan} = require('../server/receipt-photo.cjs');
const load = () => import('../supabase/functions/receipt-jobs/photo-evidence.mjs');

// Fabricated print data. Use the same visual checks and normalizer that write
// crop results, including the year-only uncertainties and the six cut ends.
function fixture() {
  const counts = [3,11,10,9];
  const common = {data:'',origemData:'linha',descricao:'',valor:null,moeda:'',tipo:'',parcela:'',
    instituicao:'Banco fictício',referencia:'',categoria:'Outros',linhas:[],incertezas:[],posicaoValor:null,
    cobranca:{origem:'incerta',valor:null,moeda:''},cashback:{valor:null,moeda:''}};
  const dates = ['28/12','26/12','15/12','10/12'];
  return counts.map((n,i) => {
    const context = {photoAuto:true,pageStart:i+1,pageEnd:i+1,totalPages:4,imageSlice:{height:2000,before:i ? 60 : 0,after:i<3 ? 60 : 0}};
    const itens = Array.from({length:n},(_,j) => {
      const credit = i === 3 && j === 7;
      const descricao = credit ? 'Inclusão de Pagamento' : 'Loja fictícia ' + i + '-' + j;
      const date = j === 0 ? dates[i] : String((i === 2 && j>5 ? 27 : +dates[i].slice(0,2))-j).padStart(2,'0') + '/12';
      const parcela = (i===1 && j===n-1) || (i===2 && j<8) ? '3/3' : '';
      const valor = credit ? 3123.45 : 12.34;
      const evidencia = date+' '+descricao+(credit?' R$ -3.123,45':' R$ 12,34')+(parcela && i!==2 ? ' Parcela 3 de 3' : '');
      return {...common,descricao,valor,moeda:'BRL',tipo:credit?'receita':'despesa',parcela,evidencia,
        cobranca:{origem:'unica_moeda',valor,moeda:'BRL'},incertezas:[j%2?'Ano não visível.':'Ano da operação não visível.'],
        posicaoValor:Math.round(76+844*j/(n-1))};
    });
    if (i) itens.unshift({...common,origemData:'ausente',parcela:i===2?'3/3':'',
      evidencia:'Cartão final 4321'+(i===2?'; Parcela 3 de 3':i===3?'; lançamento cortado na borda superior':'')});
    if (i<3) itens.push({...common,evidencia:dates[i+1]+(i===1?'; valor parcialmente cortado na borda inferior':'')});
    const excluded = Array.from({length:[2,0,1,1][i]},()=>({motivo:'resumo',operacao:false,linhas:[]}));
    const raw = {itens,excluidos:excluded,avisos:[],completo:true,leituraVisual:{layout:'lista',cabecalhos:[],
      movimentosVisiveis:itens.length,ultimaDescricao:i===3?itens.at(-1).descricao:i===1?'Descrição não visível; operação iniciada por '+dates[i+1]:''}};
    const visual=visualReading(raw,context,null);
    const result=normalize(visual.raw,{lines:[],moneyLines:[]},null,[],['Outros']);
    Object.assign(result,{reviewMode:'compared',visualAudit:visual.audit,visualContext:visual.visualContext,partial:true,verified:false});
    result.coverage.complete=false;
    result.avisos.push(...visual.audit.issues);
    result.photoPlan=photoPlan(result,context,['Outros']);
    return {job_id:'job-ficticio',document_id:'print-ficticio',page_index:i,media_type:'image/jpeg',context,
      first_result:structuredClone(result),result};
  });
}

function changeItem(pages, page, index, fields) {
  for(const read of [pages[page].first_result,pages[page].result])Object.assign(read.itens.at(index),fields);
}

test('quatro recortes preservam 33 operações e suas posições, sem assumir o ano nem duplicar as seis bordas',async()=>{
  const {photoEvidence}=await load(),pages=fixture(),before=structuredClone(pages);
  const rows=photoEvidence(pages);
  assert.equal(rows.length,33);
  assert.deepEqual(pages,before);
  assert.deepEqual(pages.map(page=>rows.filter(r=>r.page===page).length),[3,11,10,9]);
  assert.equal(rows[3].index,1);
  assert.equal(rows[3].day,26);
  assert.equal(rows[3].month,12);
  assert.equal(rows.filter(r=>r.item.parcela==='3/3').length,9);
  assert.equal(rows.filter(r=>r.item.tipo==='receita')[0].item.valor,3123.45);
  for(const row of rows){
    assert.equal(row.item,row.page.result.itens[row.index]);
    assert.equal(row.item.data,'');
    assert.deepEqual(Object.keys(row).sort(),['day','index','item','month','page']);
  }
});

test('documento incompleto, outra origem, avisos adicionais e falha de contagem impedem a recuperação',async()=>{
  const {photoEvidence}=await load(),base=fixture();
  for(const empty of [null,{},[],[base[0]],base.slice(1)]) assert.equal(photoEvidence(empty),null);
  for(const change of [
    p=>p.reverse(),p=>p[2].page_index=0,p=>p[1].job_id='outro',p=>p[1].document_id='outro',
    p=>p[0].media_type='application/pdf',p=>p[1].context.photoAuto=false,p=>p[2].context.totalPages=5,
    p=>p[0].context.imageSlice.before=60,p=>p[1].context.imageSlice.after=0,p=>p[3].context.imageSlice.height=0,
    p=>p[1].first_result.itens[2].valor=2,p=>p[2].result.visualContext.lastHeading='Hoje',
    p=>p[1].result.avisos.push('Valor não conferido.'),p=>p[2].result.excluded.push({motivo:'outro',operacao:true}),
    p=>p[0].result.visualAudit.visibleCount--,p=>p[0].result.visualAudit.issues.push('Linha ausente'),
    p=>p[2].result.ledger.missing.push(1),p=>p[1].result.expectedCount=34,
    p=>p[0].result.photoPlan.entries[0].tx={amount:12.34},
    p=>p[1].result.visualAudit.last='Descrição não visível; operação iniciada por 01/05',
    p=>p[3].result.visualAudit.last='Outra compra'
  ]){
    const pages=structuredClone(base);change(pages);
    assert.equal(photoEvidence(pages),null,String(change));
  }
});

test('fragmento ambíguo, operação deslocada e divergência de data ou parcela não podem sumir na emenda',async()=>{
  const {photoEvidence}=await load(),base=fixture();
  for(const [i,index,fields] of [
    [0,-1,{evidencia:'25/12'}],[0,-1,{evidencia:'26/12 Loja cortada'}],[0,-1,{valor:12.34}],
    [1,0,{posicaoValor:34}],[1,0,{tipo:'despesa'}],[1,0,{descricao:'Loja'}],[1,0,{referencia:'REF'}],
    [1,0,{evidencia:'Cartão final 4321; R$ 13,00'}],[1,0,{origemData:'linha'}],
    [2,0,{evidencia:'Cartão final 4321; Parcela 2 de 3',parcela:'2/3'}],[2,0,{parcela:'2/3'}],
    [1,1,{posicaoValor:20}],[1,1,{posicaoValor:110}],[0,-2,{posicaoValor:860}],[0,-2,{posicaoValor:990}],
    [2,2,{posicaoValor:76}],[2,3,{posicaoValor:null}]
  ]){
    const pages=structuredClone(base);changeItem(pages,i,index,fields);
    assert.equal(photoEvidence(pages),null,JSON.stringify(fields));
  }
  const samePosition=structuredClone(base);
  changeItem(samePosition,0,-2,{posicaoValor:969});
  changeItem(samePosition,1,1,{posicaoValor:31});
  assert.equal(photoEvidence(samePosition),null);
});

test('data, descrição, valor, sentido e parcela precisam concordar sem outra dúvida da leitura',async()=>{
  const {photoEvidence}=await load(),base=fixture();
  for(const fields of [
    {data:'2026-01-01'},{origemData:'grupo'},{grupoSemData:false},{invalid:true},
    {revisar:['Ano e valor incertos.']},{incertezas:['Moeda não identificada.']},
    {cashback:{valor:1,moeda:'BRL'}},{cobranca:{origem:'unica_moeda',valor:12.35,moeda:'BRL'}},
    {valor:12.345},{moeda:'USD'},{tipo:'receita'},{parcela:'5/2'},{descricao:'Loja diferente'},
    ...['31/04 Loja fictícia 0-0 R$ 12,34','00/12 Loja fictícia 0-0 R$ 12,34',
      '28/12 Loja fictícia 0-0 R$ 12,35','28/12 Loja fictícia 0-0 R$ -12,34',
      '28/12 Loja fictícia 0-0 R$ 12,34 Parcela 1 de 2','28/12 Loja fictícia 0-0 USD 12,34'].map(evidencia=>({evidencia}))
  ]){
    const pages=structuredClone(base);changeItem(pages,0,0,fields);
    assert.equal(photoEvidence(pages),null,JSON.stringify(fields));
  }
  const pages=structuredClone(base);
  changeItem(pages,3,8,{evidencia:'03/12 Inclusão de Pagamento R$ 3.123,45'});
  assert.equal(photoEvidence(pages),null);
});

const statementJob='70000000-0000-4000-8000-000000000001';
const statementOwner='70000000-0000-4000-8000-000000000002';
function statementFixture(){
  const pages=fixture(),installments=[];
  const summaries=[['Total da fatura R$ 394,88','Valor a pagar R$ 394,88'],[],
    ['Subtotal R$ 271,48'],['Subtotal R$ 123,40']];
  for(const [i,page] of pages.entries()){
    Object.assign(page,{job_id:statementJob,uploaded:true,sha256:String(i+1).repeat(64)});
    for(const read of [page.first_result,page.result]){
      read.cartao='';
      for(const item of read.itens){
        item.instituicao='';
        if(item.parcela && !item.invalid)item.evidencia=item.evidencia.replace(/^(\d\d)\/12 /,'$1/10 ');
      }
      if(i===1){
        read.itens.at(-1).evidencia='15/10; valor parcialmente cortado na borda inferior';
        read.visualAudit.last='Descrição não visível; operação iniciada por 15/10';
      }
      read.excluded.forEach((summary,n)=>{summary.descricao=summaries[i][n];summary.explicacao='Resumo';});
    }
    for(const item of page.result.itens.filter(row=>row.parcela && !row.invalid)){
      const day=item.evidencia.slice(0,2),key='c6:v1:ficticia-'+installments.length;
      installments.push({id:'anterior-'+installments.length,account:'C6',type:'despesa',currency:'BRL',amount:12.34,
        desc:item.descricao,date:'2026-12-'+day,purchaseDate:'2026-10-'+day,installment:'3/3',seriesKey:key,
        billClosingDate:'2026-12-29',billDueDate:'2027-01-05',billDateObserved:false});
    }
  }
  assert.equal(installments.length,9);
  // Only the first installment row has a fully visible printed suffix. The
  // eight rows with a cropped suffix must already be present in the folder.
  return {pages,existing:installments.slice(1),printed:installments[0],categories:['Outros']};
}

test('fatura sem ano usa oito parcelas da pasta, preserva o pagamento e não repete lançamentos no reenvio',async()=>{
  const {planPhotoStatement}=await import('../supabase/functions/receipt-jobs/photo-statement.mjs');
  const input=statementFixture(),before=structuredClone(input);
  const plan=planPhotoStatement(input);
  assert.equal(plan.reason,undefined);
  assert.deepEqual(input,before);
  assert.deepEqual([plan.rows,plan.fragments,plan.expenses,plan.subtotals,plan.anchors],[33,6,32,2,8]);
  assert.deepEqual(plan.matched,input.existing.map(t=>t.id));
  assert.equal(plan.transactions.length,27);
  assert.equal(plan.sources.filter(Boolean).length,25);
  const payment=plan.transactions.find(tx=>tx.type==='receita');
  assert.deepEqual([payment.date,payment.amount,payment.creditKind,payment.c6Section],
    ['2026-12-03',3123.45,'card_payment','card_payment']);
  assert.equal(plan.transactions.find(tx=>tx.desc==='Loja fictícia 0-0').date,'2026-12-28');
  const slots=plan.transactions.filter(tx=>tx.installment);
  assert.deepEqual(slots.map(tx=>[tx.installment,tx.date,tx.billClosingDate,tx.billDueDate]),[
    ['1/3','2026-10-16','2026-10-29','2026-11-05'],
    ['2/3','2026-11-16','2026-11-29','2026-12-05'],
    ['3/3','2026-12-16','2026-12-29','2027-01-05']
  ]);
  assert.ok(slots.every(t=>t.desc===input.printed.desc && t.purchaseDate==='2026-10-16' && t.amount===12.34));
  const printed=plan.transactions.filter((tx,i)=>plan.sources[i] && tx.type==='despesa');
  assert.equal([...input.existing,...printed].reduce((sum,t)=>sum+Math.round(t.amount*100),0),39488);
  const saved=plan.transactions.map((t,i)=>({...t,id:'salvo-'+i}));
  const again=planPhotoStatement({...input,existing:[...input.existing,...saved]});
  assert.deepEqual(again.transactions,[]);
  assert.equal(new Set(again.matched).size,33);
});

test('um centavo diferente só é conciliado em parcela projetada de série conhecida, sem reescrever o original',async()=>{
  const {planPhotoStatement}=await import('../supabase/functions/receipt-jobs/photo-statement.mjs');
  for(const amount of [12.33,12.35]){
    const input=statementFixture();
    input.existing.unshift({...input.printed,amount});
    const previous=structuredClone(input.existing);
    const plan=planPhotoStatement(input);
    assert.equal(plan.rounding,1);
    assert.equal(plan.anchors,8);
    assert.deepEqual(plan.matched,previous.map(tx=>tx.id));
    assert.ok(plan.transactions.every(tx=>!tx.installment));
    assert.deepEqual(input.existing,previous);
    for(const altered of [{billDateObserved:true},{seriesKey:null},{billClosingDate:null}]){
      const existing=[{...previous[0],...altered},...previous.slice(1)];
      assert.equal(planPhotoStatement({...input,existing}).reason,'amount');
    }
  }
});

test('total ou subtotal incorreto, âncoras insuficientes e ciclos conflitantes impedem a conciliação',async()=>{
  const {planPhotoStatement}=await import('../supabase/functions/receipt-jobs/photo-statement.mjs');
  for(const [reason,change] of [
    ['subtotals',x=>x.pages[0].result.excluded[0].descricao='Total da fatura R$ 394,89'],
    ['subtotals',x=>{x.pages[2].result.excluded[0].descricao='Subtotal R$ 271,49';x.pages[3].result.excluded[0].descricao='Subtotal R$ 123,39';}],
    ['cycle',x=>x.existing.splice(2)],['cycle',x=>x.existing[2].billClosingDate='2026-11-29'],
    ['cycle',x=>x.existing[0].billDueDate='2027-01-06'],['cycle',x=>x.existing[1].account='Outra conta'],
    ['series',x=>x.existing.pop()],['series',x=>x.existing.unshift({...x.printed,amount:12.36})],
    ['calendar',x=>changeItem(x.pages,0,0,{evidencia:'31/12 Loja fictícia 0-0 R$ 12,34'})]
  ]){
    const input=statementFixture();change(input);
    assert.deepEqual(planPhotoStatement(input),{reason},String(change));
  }
});

test('reconcilePhoto confere o snapshot da prévia, recusa versão obsoleta e aplica uma única vez',async()=>{
  const {createBackend}=await import('../supabase/functions/receipt-jobs/core.mjs');
  const {pages,existing,categories}=statementFixture(),commits=[];
  const job={id:statementJob,user_id:statementOwner,folder_id:'pasta-teste',status:'ready',total_pages:4,
    committed_at:null,document_auto:false,extra_rows:[],categories,
    photo_notice:{pending:Array.from({length:39},()=>({reason:'Leitura incompleta'})),items:[],duplicates:0,excluded:0}};
  const folder={updated_at:'2026-12-30T14:00:00Z',transactions:existing};
  const backend=createBackend({url:'https://db.invalid',serviceKey:'mock',fetcher:async(raw,options={})=>{
    const {origin,pathname,searchParams}=new URL(raw);
    assert.equal(origin,'https://db.invalid');
    if(pathname==='/rest/v1/receipt_jobs'){
      assert.equal(searchParams.get('id'),'eq.'+statementJob);
      assert.match(searchParams.get('expires_at'),/^gt\./);
      return Response.json([job]);
    }
    if(pathname==='/rest/v1/receipt_job_pages'){
      assert.equal(searchParams.get('job_id'),'eq.'+statementJob);
      return Response.json(pages);
    }
    if(pathname==='/rest/v1/pastas'){
      assert.equal(searchParams.get('user_id'),'eq.'+statementOwner);
      assert.equal(searchParams.get('id'),'eq.'+job.folder_id);
      return Response.json([folder]);
    }
    if(pathname==='/rest/v1/rpc/receipt_finish_photo_statement'){
      assert.equal(options.method,'POST');
      const args=JSON.parse(options.body);commits.push(args);
      assert.equal(args.p_user,statementOwner);
      assert.equal(args.p_id,statementJob);
      assert.equal(args.p_version,folder.updated_at);
      assert.deepEqual(args.p_matched,existing.map(t=>t.id));
      assert.deepEqual([args.p_rows,args.p_fragments,args.p_txs.length],[33,6,27]);
      assert.equal(args.p_txs.filter(t=>t.photoSource).length,25);
      for(const t of args.p_txs.filter(t=>t.photoSource)){
        assert.equal(t.photoSource.hash,pages[t.sourcePage-1].sha256);
        assert.match(t.photoSource.row,/^[a-f0-9]{64}$/);
        assert.equal(t.photoSource.occurrence,1);
      }
      job.status='committed';
      job.photo_notice={fragments:6,duplicates:8,pending:[],items:args.p_txs};
      return Response.json('committed');
    }
    throw Error('Unexpected request '+pathname);
  }});
  const preview=await backend.reconcilePhoto(statementJob,'preview');
  assert.equal(preview.state,'preview');
  assert.deepEqual([preview.rows,preview.fragments,preview.matched,preview.printed,preview.adjacent],[33,6,8,25,2]);
  assert.match(preview.snapshot,/^[a-f0-9]{64}$/);
  assert.equal(preview.transactions,undefined);
  assert.equal(commits.length,0);
  folder.updated_at='2026-12-30T14:00:01Z';
  assert.deepEqual(await backend.reconcilePhoto(statementJob,'apply',preview.snapshot),{state:'changed'});
  const current=await backend.reconcilePhoto(statementJob,'preview');
  assert.notEqual(current.snapshot,preview.snapshot);
  assert.equal(commits.length,0);
  assert.equal((await backend.reconcilePhoto(statementJob,'apply',current.snapshot)).state,'committed');
  assert.deepEqual(await backend.reconcilePhoto(statementJob,'apply',current.snapshot),{state:'already_committed'});
  assert.equal(commits.length,1);
});
