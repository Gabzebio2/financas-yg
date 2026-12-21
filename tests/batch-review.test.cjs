const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../js/batch.js'), 'utf8');

function setup(extra = {}) {
  const nodes = new Map(), ready = [], notices = [];
  let saved, savedCount = 0, activeConfirmation = null;
  const confirmations = [];
  function node(id) {
    if (!nodes.has(id)) {
      const events = new Map(), classes = new Set();
      nodes.set(id, {
        value: '', innerHTML: '', textContent: '', checked: false, disabled: false,
        dataset: {}, className: '',
        classList: { add: (s) => classes.add(s), remove: (s) => classes.delete(s), contains: (s) => classes.has(s), toggle(s, yes) { if (yes ?? !classes.has(s)) classes.add(s); else classes.delete(s); } },
        addEventListener(name, fn) { events.set(name, fn); },
        fire(name, target) { return events.get(name)?.({ target: target || this }); },
        focus() {}, click() { this.fire('click'); },
      });
    }
    return nodes.get(id);
  }
  const currencies = ['BRL', 'CLP', 'PYG', 'USD', 'EUR', 'GBP', 'USDT', 'USDC'];
  const env = {
    InstallmentSchedule: require('../js/installment-schedule.js'),
    console: { error() {} }, setTimeout, clearTimeout, AbortSignal,
    document: { addEventListener: (name, fn) => ready.push(fn) }, $: node,
    location: { protocol: 'https:', hostname: 'test.invalid' },
    CURRENCY_CODES: currencies, CURRENCIES: Object.fromEntries(currencies.map((c) => [c, { name: c, symbol: c }])),
    CARDS: ['C6', 'Nubank Gab'],
    normCur: (c) => currencies.includes(c) ? c : 'BRL',
    curFrac: (c) => ['USDT', 'USDC'].includes(c) ? 6 : ['CLP', 'PYG'].includes(c) ? 0 : 2,
    stripAccents: (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtMoney: (n, c) => `${c} ${n}`, fmtMoneyInput: (n) => String(n), fmtDate: (iso) => iso.split('-').reverse().join('/'),
    fmtMonth: (iso) => iso.split('-').reverse().join('/'),
    isValidISODate: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s,
    daysInMonth: (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(),
    dupTxKey: (...v) => v.join('|'),
    maskMoneyEl() {}, moneyInputValue: (el) => Number(el.value),
    toast: (msg) => notices.push(msg),
    askConfirm(title, text, callback, options) {
      activeConfirmation = { title, text, callback, options }; confirmations.push(activeConfirmation);
      node('#modal-confirm').classList.remove('hidden');
    },
    Dashboard: { getCats: () => ['Essencial', 'Outros'], existingTxKeys: () => new Set(), existingSeriesKeys: () => new Set(), appendImported(rows) { savedCount++; saved = JSON.parse(JSON.stringify(rows)); return rows.length; } },
    Receipt: { prepareFile: async () => ({ mediaType: 'image/png', data: 'fake' }) },
    TransactionCategories: require('../js/transaction-categories.js'),
    Cloud: { getToken: () => 'test-token' },
    ...extra,
  };
  const context = vm.createContext(env);
  const core = fs.readFileSync(path.resolve(__dirname, '../js/app.js'), 'utf8');
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../js/import-dates.js'), 'utf8'), context);
  vm.runInContext(core.slice(core.indexOf('const ImportMatch ='), core.indexOf("// 'YYYY-MM-DD'")), context);
  vm.runInContext(source.replace('return { open, openWithFiles, ingestAiResult, refreshPreview };', 'return { open, close, openWithFiles, ingestAiResult, refreshPreview, save, fromPhotos, fromFiles };') + '\nthis.batch = Batch;', context);
  ready.forEach((fn) => fn());
  const batch = context.batch;
  batch.open();
  node('#modal-confirm').classList.add('hidden');
  return { batch, node, notices, saved: () => saved, savedCount: () => savedCount, context, confirmations,
    confirm() { const c = activeConfirmation; activeConfirmation = null; node('#modal-confirm').classList.add('hidden'); c?.callback(); },
    cancel() { activeConfirmation = null; node('#modal-confirm').classList.add('hidden'); } };
}

const item = (changes = {}) => ({ data: '2026-01-31', descricao: 'Compra', valor: 25, moeda: 'BRL', tipo: 'despesa', categoria: 'Essencial', ...changes });
const complete = (pagesRead = [1]) => ({ complete: true, pagesRead, unreadablePages: [] });
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const verified = (itens, changes = {}) => ({ review: { status: 'verified', provider: 'openai', model: 'test-review', checkedCount: itens.length,
  items: itens.map((_, index) => ({ index, status: 'verified', reasons: [] })), additionalItems: [], issues: [], coverage: complete(), ...changes } });
function withDocument(itens, changes = {}) {
  const calls = [];
  const env = setup({ fetch: async (_, request) => {
    const body = JSON.parse(request.body); calls.push(body);
    return response(body.reviewOf ? verified(itens, changes) : { itens, cartao: 'C6', coverage: complete(), partial: false });
  } });
  return { ...env, calls, read: () => env.batch.fromPhotos([{ name: 'documento.png', size: 10 }]) };
}
function edit(env, index, field, value) { env.node('#batch-tbody').fire('input', { dataset: { i: String(index), f: field }, value }); }
test('retomar documento privado restaura USD e cashback; só Incluir confirma na nuvem',async()=>{
  const commits=[];let synced=0,refreshed=0;
  const env=setup({ReceiptJobs:{commit:async(id,txs)=>{commits.push({id,txs});return {transactions:txs.map(t=>({...t,id:'receipt_private-job_0'}))};},refresh(){}},Cloud:{getToken:()=> 'session',syncNow:async()=>{synced++;return true;}}});
  env.context.Dashboard.showReceiptTransactions=(id,ids)=>{assert.equal(id,'private-job');assert.deepEqual([...ids],['receipt_private-job_0']);refreshed++;return true;};
  const data={itens:[item({valor:8.78,moeda:'USD',cashback:{valor:.08,moeda:'USD'},incertezas:[],revisar:[]})],cartao:'',excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',ledger:{monetaryLines:0,accounted:0,missing:[]}};
  env.batch.open({backgroundJob:{job:{id:'private-job',status:'ready',extra_rows:[]},pages:[{document_id:'doc1',label:'print',context:{pageStart:1,pageEnd:1,totalPages:1},quick:true,first_result:data,result:data}]}});
  assert.equal(commits.length,0);assert.equal(env.node('#btn-batch-save').disabled,false);
  env.batch.save();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(commits.length,1);assert.equal(commits[0].id,'private-job');assert.equal(commits[0].txs[0].currency,'USD');assert.equal(commits[0].txs[0].amount,8.78);assert.equal(commits[0].txs[0].cashback.amount,.08);assert.equal(synced,1);assert.equal(refreshed,1);assert.equal(env.savedCount(),0);
});
test('correção de foto só oferece as exceções desmarcadas e não inclui a primeira leitura outra vez',async()=>{
 const commits=[];
 const env=setup({ReceiptJobs:{commit:async(id,txs)=>{commits.push({id,txs});return {transactions:[{id:'receipt_photo_1'}]};},refresh(){}},
   Cloud:{syncNow:async()=>true}});
 env.context.Dashboard.showReceiptTransactions=()=>true;
 env.context.Dashboard.existingTransactions=()=>[{id:'prior',date:'2026-01-31',desc:'Parecido',amount:25,currency:'BRL',type:'despesa',account:''}];
 const data={itens:[item({descricao:'Exceção'})],excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',
   ledger:{monetaryLines:0,accounted:0,missing:[]}};
 const first={...data,itens:[item({descricao:'Já salvo'}),...data.itens]};
 env.batch.open({backgroundJob:{job:{id:'photo',status:'ready',extra_rows:[],
   photo_notice:{items:[{desc:'Já salvo'}],pending:[{name:'Exceção',reason:'Possível repetição'}]}},
   pages:[{document_id:'doc',label:'Foto',context:{pageStart:1,pageEnd:1,totalPages:1},quick:true,first_result:first,result:data}]}});
 assert.equal(env.node('#batch-details').open,true);assert.equal(env.node('#btn-batch-save').disabled,true);
 assert.match(env.node('#batch-status').textContent,/fechar sem alterar/);assert.match(env.node('#batch-verification-title').textContent,/opcional/);
 assert.match(env.node('#batch-tbody').innerHTML,/Exceção/);assert.doesNotMatch(env.node('#batch-tbody').innerHTML,/Já salvo|Leitura rápida validada|Selecionado para inclusão/);
 assert.match(env.node('#batch-tbody').innerHTML,/Fora da seleção/);
 env.batch.save();assert.equal(commits.length,0);
 env.node('#batch-tbody').fire('change',{dataset:{i:'0'},checked:true,classList:{contains:c=>c==='batch-check'},closest:()=>env.node('#line')});
 env.batch.save();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(commits.length,1);assert.equal(commits[0].id,'photo');
 assert.deepEqual(Array.from(commits[0].txs,t=>t.desc),['Exceção']);
});

test('envio de foto com PDF usa filas separadas e informa qual parte falhou sem reenvio',async()=>{
 const files=[{name:'Extrato.pdf',type:'application/pdf'},{name:'Foto.png',type:'image/png'}];
 for(const fail of ['image/png','application/pdf',null]){
  const sent=[];
  const env=setup({Receipt:{documentReaderVersion:2,async *prepareParts(file){
    yield {mediaType:file.type,data:'test',label:'Página 1',documentContext:{pageStart:1,pageEnd:1,totalPages:1}};
  }},ReceiptJobs:{submit:async(tasks,extra,progress,options={})=>{
    assert.equal(tasks.length,1);assert.equal(extra.length,0);
    const type=tasks[0].part.mediaType;sent.push([type,!!options.photoAuto]);
    if(type===fail)throw Object.assign(Error('upload_failed'),{receiptJobCreated:true});
  },uploadMessage:()=> 'Retome pelo sino.'}});
  await env.batch.openWithFiles(files);
  assert.deepEqual(sent,fail==='image/png'?[['image/png',true]]:[['image/png',true],['application/pdf',false]]);
  if(fail){
   const msg=env.node('#batch-status').textContent;assert.match(msg,/Retome pelo sino/);
   if(fail==='image/png'){assert.match(msg,/PDFs ainda não foram enviados/);assert.doesNotMatch(msg,/fotos já foram enviadas/);}
   else assert.match(msg,/fotos já foram enviadas.*Não as reenvie.*PDFs não foi confirmado/);
  }else assert(env.node('#modal-batch').classList.contains('hidden'));
  assert.equal(env.savedCount(),0);
 }
});

test('erro de confirmação mantém a prévia e permite repetir o mesmo job sem recriar lançamentos',async()=>{
 let attempts=0;const env=setup({ReceiptJobs:{commit:async()=>{attempts++;throw Error('network');},refresh(){}}});
 const data={itens:[item()],excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',ledger:{monetaryLines:0,accounted:0,missing:[]}};
 env.batch.open({backgroundJob:{job:{id:'same-job',status:'ready',extra_rows:[]},pages:[{document_id:'doc1',label:'print',context:{pageStart:1,pageEnd:1,totalPages:1},quick:true,first_result:data,result:data}]}});
 env.batch.save();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(env.node('#modal-batch').classList.contains('hidden'),false);assert.equal(env.savedCount(),0);
 env.batch.save();await new Promise(resolve=>setImmediate(resolve));assert.equal(attempts,2);
});

function videoBatch(){
  const file={type:'video/mp4',name:'privado.mp4',size:500},sent=[];
  let folder='folderA',owner='ownerA',owned=true,release;
  const wait=new Promise(resolve=>{release=resolve;});
  const env=setup({
    Cloud:{getSyncState:()=>({owner}),getFolderOwner:()=>owner,ownsFolder:id=>owned&&id===folder},
    Receipt:{documentReaderVersion:2,isVideo:f=>f===file,async *prepareParts(f,{onProgress,isCurrent}){
      assert.equal(f,file);onProgress(47);await wait;
      for(let i=1;i<=2;i++){
        if(!isCurrent())return;
        yield {mediaType:'image/jpeg',data:'jpg'+i,label:'trecho '+i,
          documentContext:{pageStart:i,pageEnd:i,totalPages:2}};
      }
    }},
    ReceiptJobs:{submit:async(tasks,extra,progress,options)=>sent.push({tasks,extra,options})}
  });
  env.context.Dashboard.getImportTargetId=()=>folder;
  return {...env,sent,file,release,setFolder:v=>folder=v,setOwner:v=>owner=v,revoke:()=>owned=false};
}
test('vídeo no novo lançamento e na importação segue uma fila de fotos automática sem expor nome, vídeo ou áudio',async()=>{
  for(const picker of [true,false]){
    const env=videoBatch();
    let work;
    if(picker){
      env.batch.open();
      env.node('#btn-batch-photo').click();
      env.node('#batch-input-photo').fire('change',{files:[env.file]});
    }else work=env.batch.openWithFiles([env.file]);
    assert.match(env.node('#batch-status').textContent,/47%/);
    assert.equal(env.sent.length,0);env.release();await work;await new Promise(setImmediate);
    assert.equal(env.sent.length,1);
    const [{tasks,extra,options}]=env.sent;
    assert.equal(options.photoAuto,true);assert.equal(extra.length,0);
    assert.equal(new Set(tasks.map(t=>t.documentId)).size,1);
    assert.deepEqual(Array.from(tasks,t=>[t.part.mediaType,t.part.data]),[['image/jpeg','jpg1'],['image/jpeg','jpg2']]);
    assert.doesNotMatch(JSON.stringify(tasks),/privado|mp4/);
    assert(env.node('#modal-batch').classList.contains('hidden'));
    assert.equal(env.savedCount(),0);
  }
});
test('misturas com vídeo, retorno tardio do seletor, cancelamento, logout e troca de pasta não iniciam envio',async()=>{
  for(const other of [{name:'foto.jpg',type:'image/jpeg'},{name:'planilha.xlsx'},{name:'doc.pdf'}]){
    const env=videoBatch();
    await env.batch.openWithFiles([other,env.file]);
    assert.match(env.node('#batch-status').textContent,/vídeo por vez/);assert.equal(env.sent.length,0);
  }
  for(const change of [env=>env.batch.close(),env=>env.node('#modal-batch').classList.add('hidden'),
    env=>env.setOwner(null),env=>env.setFolder('folderB'),env=>env.setOwner('ownerB'),env=>env.revoke()]){
    const env=videoBatch();
    const reading=env.batch.openWithFiles([env.file]);
    change(env);env.release();await reading;
    assert.equal(env.sent.length,0,String(change));
  }
  const stale=videoBatch();stale.batch.open();stale.node('#btn-batch-photo').click();
  stale.batch.close();stale.batch.open();stale.release();
  stale.node('#batch-input-photo').fire('change',{files:[stale.file]});
  await new Promise(setImmediate);assert.equal(stale.sent.length,0);
});

test('PDF antigo pronto com observações inclui no primeiro clique sem abrir os detalhes',async()=>{
 const writes=[];
 const env=setup({ReceiptJobs:{commit:async(id,txs)=>{writes.push({id,txs});return {transactions:[{id:'receipt_old_0'}]};},refresh(){}},Cloud:{syncNow:async()=>true}});
 env.context.Dashboard.showReceiptTransactions=()=>true;
 const result={itens:[item()],cartao:'C6',excluded:[],avisos:['Categoria aproximada.'],partial:false,verified:true,ledger:{monetaryLines:1,accounted:1,missing:[]}};
 env.batch.open({backgroundJob:{job:{id:'old',status:'ready',extra_rows:[]},pages:[{document_id:'file',label:'PDF',context:{pageStart:1,pageEnd:1,totalPages:1},result}]}});
 assert.equal(env.node('#batch-details').open,false);
 env.node('#btn-batch-save').click();env.node('#btn-batch-save').click();await new Promise(setImmediate);
 assert.equal(writes.length,1);assert.equal(writes[0].id,'old');assert.equal(writes[0].txs.length,1);
 assert.equal(env.confirmations.length,0);assert.equal(env.node('#modal-batch').classList.contains('hidden'),true);
});

test('gravação confirmada e atualização local adiada encerra a prévia sem pedir nova inclusão',async()=>{
  let writes=0;
  const env=setup({ReceiptJobs:{commit:async()=>{writes++;return {transactions:[{id:'receipt_done_0'}]};},refresh(){}},Cloud:{syncNow:async()=>false}});
  env.context.Dashboard.showReceiptTransactions=()=>false;
  const result={itens:[item()],excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',ledger:{monetaryLines:0,accounted:0,missing:[]}};
  env.batch.open({backgroundJob:{job:{id:'done',status:'ready',extra_rows:[]},pages:[{document_id:'doc',label:'file',context:{pageStart:1,pageEnd:1,totalPages:1},result}]}});
  env.batch.save();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(writes,1);assert.equal(env.node('#modal-batch').classList.contains('hidden'),true);assert.match(env.notices.at(-1),/Inclusão confirmada na nuvem/);
});

test('excluir na conferência exige confirmação, bloqueia inclusão concorrente e libera novo envio',async()=>{
 let finish;const deleted=[],commits=[];
 const env=setup({ReceiptJobs:{discardText:'Excluir arquivo e resultado, mantendo lançamentos incluídos.',discard:async id=>{deleted.push(id);await new Promise(resolve=>finish=resolve);return {discarded:true};},commit:async()=>{commits.push(true);},message:()=> 'Erro ao excluir'}});
 const data={itens:[item()],excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',ledger:{monetaryLines:0,accounted:0,missing:[]}};
 env.batch.open({backgroundJob:{job:{id:'ready-job',status:'ready',extra_rows:[]},pages:[{document_id:'doc',label:'documento',context:{pageStart:1,pageEnd:1,totalPages:1},result:data}]}});
 assert.equal(env.node('#btn-batch-delete').classList.contains('hidden'),false);
 env.node('#btn-batch-delete').click();assert.equal(deleted.length,0);env.cancel();assert.equal(deleted.length,0);
 env.node('#btn-batch-delete').click();env.confirm();assert.deepEqual(deleted,['ready-job']);assert.equal(env.node('#btn-batch-save').disabled,true);env.batch.save();assert.equal(commits.length,0);
 finish();await new Promise(resolve=>setImmediate(resolve));assert.equal(env.node('#modal-batch').classList.contains('hidden'),true);
 env.batch.open();assert.equal(env.node('#btn-batch-delete').classList.contains('hidden'),true);assert.equal(env.savedCount(),0);
});

test('falha ao excluir mantém prévia utilizável e confirmação antiga não apaga nova leitura',async()=>{
 let attempts=0;const env=setup({ReceiptJobs:{discardText:'Excluir?',discard:async()=>{attempts++;throw Error('network');},message:()=> 'Erro ao excluir'}});
 const data={itens:[item()],excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',ledger:{monetaryLines:0,accounted:0,missing:[]}};
 const opts={backgroundJob:{job:{id:'ready-job',status:'ready',extra_rows:[]},pages:[{document_id:'doc',label:'documento',context:{pageStart:1,pageEnd:1,totalPages:1},result:data}]}};
 env.batch.open(opts);env.node('#btn-batch-delete').click();env.confirm();await new Promise(resolve=>setImmediate(resolve));assert.equal(env.node('#modal-batch').classList.contains('hidden'),false);assert.equal(env.node('#btn-batch-save').disabled,false);assert.match(env.node('#batch-status').textContent,/Erro ao excluir/);
 env.node('#btn-batch-delete').click();env.batch.open();env.confirm();assert.equal(attempts,1);
});
function select(env, index, checked) { env.node('#batch-tbody').fire('change', { dataset: { i: String(index) }, checked, classList: { contains: () => true }, closest: () => ({ classList: { toggle() {} } }) }); }
function projections(env, on = true) { env.node('#batch-include-generated').checked = on; env.node('#batch-include-generated').fire('change'); }
function ingest(env, items, card = 'C6', metadata = {}) { env.batch.ingestAiResult(items, card, metadata); env.batch.refreshPreview(); }

test('lote usa o comerciante, respeita correção individual e grava a preferência', () => {
  const env = setup();
  env.context.Dashboard.getCats = () => ['Saúde', 'Mercado', 'Receita', 'Outros'];
  ingest(env, [item({descricao:'Farmácia Modelo', categoria:'Outros'}), item({descricao:'Supermercado Central', categoria:'Outros'}),
    item({descricao:'Transferencia recibida', categoria:'Mercado', tipo:'receita'})]);
  edit(env, 1, 'cat', 'Outros');
  env.batch.save(); env.confirm();
  assert.deepEqual(env.saved().map(t => [t.category, !!t.categoryEdited]),
    [['Saúde', false], ['Outros', true], ['Receita', false]]);
});

test('plataforma única fica pré-selecionada e é salva; lote misto preserva conta por arquivo', () => {
  const env = setup({CARDS:['Ether.fi','Ueno','Itaú','Ugly Cash']});
  ingest(env, [item({valor:8.78,moeda:'USD'})], 'Ether.fi');
  assert.equal(env.node('#batch-acc').value,'Ether.fi');
  ingest(env, [item({valor:15000,moeda:'PYG',descricao:'Mercado'})], 'Ueno');
  assert.equal(env.node('#batch-acc').value,'original');
  env.batch.save(); env.confirm();
  assert.deepEqual(env.saved().map(r=>[r.account,r.currency,r.amount]),[['Ether.fi','USD',8.78],['Ueno','PYG',15000]]);
});
test('conta desconhecida não herda a anterior e escolha manual permanece após nova leitura', () => {
  const env = setup({CARDS:['Ether.fi','Ueno','Itaú','Ugly Cash']});
  ingest(env, [item()], 'Ugly Cash');
  ingest(env, [item({valor:30})], '');
  assert.equal(env.node('#batch-acc').value,'original');
  env.node('#batch-acc').value='Itaú'; env.node('#batch-acc').fire('change');
  ingest(env, [item({valor:40})], 'Ueno');
  assert.equal(env.node('#batch-acc').value,'Itaú');
  env.batch.save(); env.confirm(); assert.deepEqual(env.saved().map(r=>r.account),['Itaú','Itaú','Itaú']);
});
test('retomar resultado privado mantém seleção da plataforma e inclusão direta após conferência automática', async () => {
  let transactions;
  const env = setup({CARDS:['Ugly Cash'],ReceiptJobs:{commit:async(_,txs)=>{transactions=txs;return {transactions:txs};},refresh(){}},Cloud:{getToken:()=> 'session',syncNow:async()=>true}});
  const data={itens:[item({instituicao:'Ugly Cash'})],cartao:'Ugly Cash',excluded:[],avisos:[],partial:false,verified:true,reviewMode:'automatic',ledger:{monetaryLines:0,accounted:0,missing:[]}};
  env.batch.open({backgroundJob:{job:{id:'job',status:'ready',extra_rows:[]},pages:[{document_id:'doc',label:'print',context:{pageStart:1,pageEnd:1,totalPages:1},quick:true,first_result:data,result:data}]}});
  assert.equal(env.node('#batch-acc').value,'Ugly Cash'); assert.equal(env.node('#btn-batch-save').disabled,false);
  env.batch.save(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(env.confirmations.length,0); assert.equal(transactions[0].account,'Ugly Cash');
});

test('duas leituras automáticas concordantes incluem de uma vez sem enviar histórico local', async () => {
  const originals = [item({ tipo: 'receita', valor: 100, moeda: 'USD' }), item({ valor: 40 })];
  const env = withDocument(originals);
  env.context.Dashboard.existingTransactions = () => [{ id: 'private', date: '2025-01-01', desc: 'HISTORICO PRIVADO', amount: 999, type: 'despesa', currency: 'BRL' }];
  await env.read();
  assert.equal(env.calls.length, 2);
  const [first, second] = env.calls;
  assert.deepEqual(second.image, first.image); assert.deepEqual(second.documentContext, first.documentContext);
  assert.deepEqual(second.reviewOf, { itens: originals, cartao: 'C6', coverage: complete(), partial: false });
  assert.doesNotMatch(JSON.stringify(env.calls), /HISTORICO PRIVADO/);
  assert.equal(env.node('#batch-details').open, false);
  assert.equal(env.node('#btn-batch-save').disabled, false);
  env.node('#btn-batch-save').click();
  assert.equal(env.confirmations.length, 0); assert.equal(env.saved().length, 2);
});

test('divergência, adicional e coincidência fraca ficam selecionadas e um clique inclui tudo', async () => {
  const env = withDocument([item(), item({ descricao: 'Outro café' })], { status: 'attention',
    items: [{ index: 0, status: 'verified', reasons: [] }, { index: 1, status: 'attention', reasons: ['Confira o valor'] }],
    additionalItems: [item({ valor: 40, descricao: 'Item adicional' })] });
  await env.read();
  assert.equal(env.node('#btn-batch-save').disabled, false);
  assert.doesNotMatch(env.node('#batch-tbody').innerHTML, /data-reviewed|data-distinct/);
  env.batch.save(); assert.equal(env.confirmations.length, 0);
  assert.deepEqual(env.saved().map((r) => r.amount), [25,25,40]);
});

test('falha da segunda conferência mantém observações visíveis e permite salvar itens válidos em um clique', async () => {
  const env = setup({ fetch: async (_, request) => JSON.parse(request.body).reviewOf ? response({ error: 'revisao_indisponivel' }, 503) : response({ itens: [item()], coverage: complete(), partial: false }) });
  await env.batch.fromPhotos([{ name: 'foto.png', size: 10 }]);
  assert.equal(env.node('#btn-batch-save').disabled, false);
  assert.equal(env.node('#batch-verification').classList.contains('is-verified'), false);
  env.batch.save();
  assert.equal(env.confirmations.length,0); assert.equal(env.saved()[0].amount,25);
});

test('cobertura parcial indica os avisos e salva diretamente os itens válidos', async () => {
  const env = withDocument([item()], { coverage: { complete: false, pagesRead: [], unreadablePages: [1] }, issues: ['Total não confirmado'] });
  await env.read();
  assert.equal(env.node('#btn-batch-save').disabled, false);
  env.batch.save();
  assert.equal(env.confirmations.length, 0); assert.equal(env.saved().length, 1);
});

test('data ausente com vizinhos do mesmo arquivo é estimada e incluída com metadados em um clique', async () => {
  const env = withDocument([item({ data: '2026-01-10', valor: 10 }), item({ data: '', valor: 20 }), item({ data: '2026-01-14', valor: 30 })]);
  await env.read();
  assert.match(env.node('#batch-review-summary').textContent, /1 data\(s\) estimada/);
  assert.equal(env.node('#btn-batch-save').disabled, false);
  env.batch.save(); assert.equal(env.confirmations.length, 0);
  assert.equal(env.saved()[1].date, '2026-01-12'); assert.equal(env.saved()[1].dateEstimated, true);
  assert.deepEqual(env.saved()[1].dateEstimate, { method: 'between', previousDate: '2026-01-10', nextDate: '2026-01-14' });
  assert.equal(env.saved()[0].dateEstimated, undefined);
});

test('arquivo sem âncora não toma data emprestada de outro, e item inválido fica fora com razão visível', async () => {
  const env = setup({ fetch: async (_, request) => {
    const body = JSON.parse(request.body), itens = [item({ data: body.image.data === 'a' ? '' : '2026-01-15', valor: body.image.data === 'a' ? 10 : 20 })];
    return response(body.reviewOf ? verified(itens) : { itens, coverage: complete(), partial: false });
  }, Receipt: { async *prepareParts(file) { yield { data: file.name, mediaType: 'image/png', label: 'imagem', documentContext: { pageStart: 1, pageEnd: 1, totalPages: 1 } }; } } });
  await env.batch.fromPhotos([{ name: 'a', size: 10 },{ name: 'b', size: 10 }]);
  assert.match(env.node('#batch-count').textContent, /1 de 2 selecionadas/);
  assert.match(env.node('#batch-review-summary').textContent, /sem dados válidos ficaram fora/);
  env.batch.save(); env.confirm(); assert.equal(env.saved().length, 1); assert.equal(env.saved()[0].amount, 20);
});

test('nenhum item válido mantém botão desabilitado e a correção opcional permite inclusão', async () => {
  const env = withDocument([item({ data: '' })]); await env.read();
  assert.equal(env.node('#btn-batch-save').disabled, true);
  assert.match(env.node('#batch-verification-title').textContent, /Nenhum lançamento válido/);
  env.batch.save(); assert.equal(env.saved(), undefined); assert.equal(env.confirmations.length, 0);
  edit(env, 0, 'date', '2026-02-01');
  assert.equal(env.node('#btn-batch-save').disabled, false);
  env.batch.save(); env.confirm(); assert.equal(env.saved()[0].date, '2026-02-01');
});

test('edição manual de data estimada elimina sua marca e vira âncora observada', async () => {
  const env = withDocument([item({ data: '2026-01-10', valor: 10 }),item({ data: '', valor: 20 })]);
  await env.read(); edit(env, 1, 'date', '2026-01-20'); env.batch.save(); env.confirm();
  assert.equal(env.saved()[1].date, '2026-01-20'); assert.equal(env.saved()[1].dateEstimated, undefined);
  assert.equal(env.saved()[1].dateEstimate, undefined);
});

test('mesma referência e dados exatos são desmarcados, sem excluir compras só com valor/data iguais', () => {
  const env = setup();
  env.context.Dashboard.existingTransactions = () => [{ id: 'old', date: '2026-01-31', desc: 'Compra', amount: 25, currency: 'BRL', type: 'despesa', account: 'C6', referenceId: 'REF-A' }];
  ingest(env, [item({ referencia: 'REF-A' }),item({ referencia: 'REF-B' }),item({ descricao: 'Sem referência' })]);
  assert.match(env.node('#batch-count').textContent, /2 de 3 selecionadas/);
  assert.match(env.node('#batch-review-summary').textContent, /1 lançamento\(s\) já registrado/);
  env.batch.save(); assert.equal(env.confirmations.length,0);
  assert.deepEqual(env.saved().map((r) => r.referenceId || ''), ['REF-B','']);
});

test('repetição exata no lote vem fora e pode ser selecionada explicitamente sem novo diálogo', () => {
  const env = setup(); ingest(env, [item({ referencia: 'REF' }),item({ referencia: 'REF' })]);
  assert.match(env.node('#batch-count').textContent, /1 de 2 selecionadas/);
  select(env, 1, true); env.batch.save();
  assert.equal(env.confirmations.length,0); assert.equal(env.saved().length, 2);
});

test('parcelas distintas com os mesmos dados da compra e referência comum sobrevivem à conferência', () => {
  const env = setup();
  const old = {date:'2026-08-03',desc:'Loja exemplo',amount:12,currency:'BRL',type:'despesa',account:'C6',referenceId:'SERIE',installment:'2/5'};
  env.context.Dashboard.existingTransactions = () => [old];
  const row = (n, extra={}) => item({data:old.date,descricao:'Loja exemplo - Parcela '+n+'/5',valor:12,referencia:'SERIE', ...extra});
  ingest(env,[row(2),row(3),row(4),row(3,{descricao:'Outro comércio - Parcela 3/5'})],'C6');
  assert.match(env.node('#batch-count').textContent,/3 de 20 selecionadas/);
  env.batch.save();if(env.confirmations.length)env.confirm();
  assert.deepEqual(env.saved().map(t=>[t.desc,t.installment,t.date]),[
    ['Loja exemplo','3/5','2026-08-03'],['Loja exemplo','4/5','2026-08-03'],['Outro comércio','3/5','2026-08-03']]);
});

test('fatura C6 monta 18 séries desde a compra, conservando valores, sem ativar projeções', () => {
  const env=setup();
  const dates=['2026-01-31','2026-06-18','2026-07-22','2026-08-04','2026-10-11'];
  const rows=Array.from({length:18},(_,i)=>item({data:dates[i%dates.length],descricao:'Comércio '+i+' - Parcela 3/6',
    parcela:i%2?'Parcela 3/6':'',valor:12+i,billingMonth:'2026-11'}));
  ingest(env,rows,'C6',{statementCheck:{source:'c6_invoice'}});
  assert.match(env.node('#batch-count').textContent,/108 de 108 selecionadas/);
  env.batch.save();if(env.confirmations.length)env.confirm();
  const saved=env.saved();assert.equal(new Set(saved.map(t=>t.seriesKey)).size,18);
  rows.forEach((r,i)=>{
    const series=saved.filter(t=>t.desc==='Comércio '+i);
    assert.equal(series.length,6);assert.deepEqual(series.map(t=>t.installment),['1/6','2/6','3/6','4/6','5/6','6/6']);
    assert(series.every(t=>!t.statementMonth && t.purchaseDate===r.data && t.amount===r.valor));
    assert.equal(series[0].date,r.data);
  });
  assert.deepEqual(saved.filter(t=>t.desc==='Comércio 0').map(t=>t.date),['2026-01-31','2026-02-28','2026-03-31','2026-04-30','2026-05-31','2026-06-30']);
});

test('fatura C6 com conferência incompleta bloqueia a inclusão até com linhas válidas', () => {
  const reason='O subtotal do cartão difere das compras lidas.';
  for (const serverReason of ['',reason]) {
    let commits=0,checks=0;
    const env=setup({ReceiptJobs:{commit:()=>{commits++;}},C6Subtotals:{check(pages){
      checks++;assert.equal(pages.length,1);assert.equal(pages[0].document_id,'pdf');return reason;
    }}});
    const data={itens:[item()],cartao:'C6',statementCheck:{source:'c6_invoice'},excluded:[],avisos:[],partial:false,verified:true};
    env.batch.open({backgroundJob:{statementError:serverReason,job:{id:'job',status:'ready',extra_rows:[]},pages:[{document_id:'pdf',label:'Fatura',context:{pageStart:1,pageEnd:1,totalPages:1},result:data}]}});
    assert.equal(checks,serverReason?0:1);
    assert.equal(env.node('#btn-batch-save').disabled,true);
    assert.equal(env.node('#btn-batch-delete').classList.contains('hidden'),false);
    assert.match(env.node('#batch-status').textContent,/subtotal do cartão/);
    env.batch.save();assert.equal(commits,0);assert.equal(env.confirmations.length,0);
  }
});

test('concorrência ao confirmar parcelas atualiza a prévia ou informa que já estavam na pasta',async()=>{
  for (const changed of [true,false]) {
    let syncs=0,opens=0,commits=0;
    const env=setup({ReceiptJobs:{commit:async()=>{commits++;if(changed)throw Error('c6_series_changed');return {transactions:[]};},refresh(){}},
      Cloud:{syncNow:async()=>{syncs++;return true;}},C6Subtotals:{check:()=>null}});
    env.context.Dashboard.showReceiptTransactions=()=>{opens++;return true;};
    const report={itens:[item({parcela:'2/3'})],cartao:'C6',statementCheck:{source:'c6_invoice'},excluded:[],avisos:[],partial:false,verified:true};
    env.batch.open({backgroundJob:{job:{id:'job',status:'ready',extra_rows:[]},pages:[{document_id:'pdf',label:'Fatura',context:{pageStart:1,pageEnd:1,totalPages:1},result:report}]}});
    env.batch.save();if(env.confirmations.length)env.confirm();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(commits,1);assert.equal(syncs,1);assert.equal(opens,0);
    assert.equal(env.node('#modal-batch').classList.contains('hidden'),!changed);
    if(changed)assert.match(env.node('#batch-status').textContent,/cronograma atualizado/);
    else assert.match(env.notices.at(-1),/já estavam na pasta/);
  }
});

test('fatura seguinte completa slots faltantes, preserva compras iguais e mantém operação única sem projeção',()=>{
  const meta={statementCheck:{source:'c6_invoice'},sourceDocumentId:'doc1'};
  const duplicate=item({descricao:'Mercado - Parcela 2/3',data:'2026-05-31',valor:19});
  const first=setup();ingest(first,[duplicate,duplicate],'C6',meta);
  first.batch.save();if(first.confirmations.length)first.confirm();const all=first.saved();
  assert.equal(all.length,6);
  const existing=all.filter((_,i)=>i!==2).map((t,i)=>({...t,id:'saved'+i}));
  const second=setup();second.context.Dashboard.existingTransactions=()=>existing;
  const later={...duplicate,descricao:'Mercado - Parcela 3/3',billingMonth:'2026-08'};
  ingest(second,[later,later,item({descricao:'Compra única',valor:81,data:'2026-08-17'})],'C6',{...meta,sourceDocumentId:'doc2'});
  second.batch.save();if(second.confirmations.length)second.confirm();
  const next=second.saved();assert.equal(next.length,2);
  const part=next.find(t=>t.installment);assert(part);assert.equal(part.installment,'3/3');assert.equal(part.date,'2026-07-31');assert.equal(part.purchaseDate,'2026-05-31');
  const simple=next.find(t=>!t.installment);assert.equal(simple.date,'2026-08-17');assert.equal(simple.seriesKey,undefined);
});

test('tarifa e estorno pareados pelo extrato entram no dia impresso, sem gerar doze cobranças',()=>{
  const env=setup();
  ingest(env,[item({descricao:'Anuidade Diferenciada',parcela:'11/12',data:'2026-10-24',valor:98,reversedFee:true}),
    item({descricao:'Estorno Tarifa',tipo:'receita',data:'2026-10-24',valor:98,reversedFee:true})],'C6',{statementCheck:{source:'c6_invoice'}});
  env.batch.save();if(env.confirmations.length)env.confirm();
  assert.deepEqual(env.saved().map(t=>[t.type,t.date,t.installment,t.seriesKey]),[
    ['despesa','2026-10-24','11/12',undefined],['receita','2026-10-24',null,undefined]]);
});

test('revisão manual C6 preserva crédito da fatura, estorno e calendário das posições',async()=>{
  let submitted;
  const env=setup({ReceiptJobs:{commit:async(_,txs)=>{submitted=txs;return {transactions:[]};},refresh(){}},
    Cloud:{syncNow:async()=>true},C6Subtotals:{check:()=>null}});
  const statementCheck={source:'c6_invoice',version:2,closingDate:'2026-10-29',dueDate:'2026-11-05',bestPurchaseDay:28};
  const result={itens:[
    item({descricao:'Compra parcelada',parcela:'5/5',data:'2026-05-30',valor:340}),
    item({descricao:'Inclusão de pagamento',tipo:'receita',data:'2026-10-05',valor:6145.28,creditKind:'card_payment'}),
    item({descricao:'Estorno de tarifa',tipo:'receita',data:'2026-10-24',valor:98}),
  ],cartao:'C6',statementCheck,excluded:[],avisos:[],partial:false,verified:true};
  env.batch.open({backgroundJob:{job:{id:'job',status:'ready',extra_rows:[]},pages:[
    {document_id:'pdf',label:'Fatura',context:{pageStart:1,pageEnd:1,totalPages:1},result}
  ]}});
  assert.match(env.node('#batch-review-summary').textContent,/fechamento em 29\/10\/2026 · vencimento em 05\/11\/2026 · melhor dia de compra 28/);
  assert.match(env.node('#batch-tbody').innerHTML,/Fatura prevista · 06\/2026/);
  assert.match(env.node('#batch-tbody').innerHTML,/Fatura · 10\/2026/);
  assert.doesNotMatch(env.node('#batch-tbody').innerHTML,/Vencimento|Vence em|05\/11\/2026/);
  assert.match(env.node('#batch-tbody').innerHTML,/>Pg recebido</);
  env.batch.save();await new Promise(resolve=>setImmediate(resolve));
  const series=submitted.filter(t=>t.installment);
  assert.deepEqual(Array.from(series,t=>[t.date,t.billDueDate,t.billClosingDate,t.billDateObserved]),[
    ['2026-05-30','2026-07-05','2026-06-29',false],['2026-06-30','2026-08-05','2026-07-29',false],
    ['2026-07-30','2026-09-05','2026-08-29',false],['2026-08-30','2026-10-05','2026-09-29',false],
    ['2026-09-30','2026-11-05','2026-10-29',true]]);
  assert.deepEqual(Array.from(submitted.filter(t=>t.type==='receita'),t=>[t.date,t.amount,t.creditKind,t.billDueDate,t.billDateObserved]),[
    ['2026-10-05',6145.28,'card_payment','2026-11-05',true],['2026-10-24',98,undefined,'2026-11-05',true]]);
});
test('editar a compra recalcula a série, conserva posições desmarcadas; cancelar descarta a edição',()=>{
  const raw=item({descricao:'Compra teste',parcela:'2/3',valor:18,data:'2026-01-31'}),meta={sourceDocumentId:'one',statementCheck:{source:'c6_invoice'}};
  const env=setup();ingest(env,[raw],'C6',meta);select(env,1,false);
  edit(env,0,'date','2026-02-28');edit(env,2,'amount','27');env.batch.refreshPreview();
  env.batch.save();if(env.confirmations.length)env.confirm();
  const amended=env.saved();
  assert.deepEqual(amended.map(t=>[t.date,t.amount,t.purchaseDate]),[['2026-02-28',27,'2026-02-28'],['2026-04-28',27,'2026-02-28']]);
  assert(amended.every(t=>t.seriesKey.includes('2026-02-28') && t.seriesKey.includes('27')));
  env.batch.open();ingest(env,[raw],'C6',meta);edit(env,2,'amount','30');env.batch.close();
  env.batch.open();ingest(env,[raw],'C6',meta);env.batch.save();if(env.confirmations.length>1)env.confirm();
  assert(env.saved().every(t=>t.amount===18 && t.purchaseDate==='2026-01-31'));
});

test('data estimada nunca comprova repetição exata para desmarcar automaticamente', async () => {
  const env = withDocument([item({ valor: 10 }),item({ data: '', referencia: 'REF' })]);
  env.context.Dashboard.existingTransactions = () => [{ id:'old',date:'2026-01-31',desc:'Compra',amount:25,currency:'BRL',type:'despesa',account:'C6',referenceId:'REF' }];
  await env.read(); assert.match(env.node('#batch-count').textContent,/2 de 2 selecionadas/);
  env.batch.save(); assert.equal(env.confirmations.length,0);
  assert.equal(env.saved().length,2); assert.equal(env.saved()[1].dateEstimated,true);
  const previousEstimated = withDocument([item({ referencia: 'REF' })]);
  previousEstimated.context.Dashboard.existingTransactions = () => [{ id:'old',date:'2026-01-31',desc:'Compra',amount:25,currency:'BRL',type:'despesa',account:'C6',referenceId:'REF',dateEstimated:true,dateEstimate:{method:'nearest',previousDate:'2026-01-31'} }];
  await previousEstimated.read(); assert.match(previousEstimated.node('#batch-count').textContent,/1 de 1 selecionadas/);
  previousEstimated.batch.save(); previousEstimated.confirm(); assert.equal(previousEstimated.saved().length,1);
});

test('referência igual com conta, tipo, moeda, data ou valor diferente não é autoexcluída', () => {
  for (const change of [{ instituicao: 'Wise' },{ tipo: 'receita' },{ moeda: 'USD' },{ data: '2026-01-30' },{ valor: 30 }]) {
    const env = setup(); ingest(env, [item({ referencia: 'REF' }),item({ referencia: 'REF', ...change })]);
    assert.match(env.node('#batch-count').textContent, /2 de 2 selecionadas/);
    env.batch.save(); if (env.confirmations.length) env.confirm(); assert.equal(env.saved().length, 2);
  }
});

test('fechar a prévia antes do clique não grava transações', () => {
  const env=setup(); ingest(env,[item(),item()]); env.batch.close(); env.batch.save();
  assert.equal(env.savedCount(),0); assert.equal(env.confirmations.length,0);
});

test('edição, seleção e registro local são reavaliados ao clicar em Incluir', () => {
  for (const change of ['edit','selection','database']) {
    const env=setup();let existing=[];env.context.Dashboard.existingTransactions=()=>existing;
    ingest(env,[item(),item({descricao:'Outra'})]);
    if (change==='edit') edit(env,0,'amount','37');
    if (change==='selection') select(env,1,false);
    if (change==='database') existing=[{id:'new',date:'2026-01-31',desc:'Compra',amount:25,type:'despesa',currency:'BRL',account:'C6'}];
    env.batch.save();
    assert.equal(env.confirmations.length,0);
    assert.deepEqual(env.saved().map(t=>[t.desc,t.amount]),change==='edit'?[['Compra',37],['Outra',25]]:change==='selection'?[['Compra',25]]:[['Outra',25]]);
  }
});

test('mudança de pasta, conta ou geração antes de Incluir protege o destino anterior', () => {
  for (const change of ['owner','folder','generation']) {
    let owner='A',folder='one'; const env=setup({Cloud:{getSyncState:()=>({owner})}});
    env.context.Dashboard.getImportTargetId=()=>folder;env.batch.open();ingest(env,[item(),item()]);
    if(change==='owner')owner='B'; if(change==='folder')folder='two';
    if(change==='generation'){env.batch.close();env.batch.open();}
    env.batch.save();assert.equal(env.savedCount(),0);
  }
});

test('duplo clique em Incluir grava o lote somente uma vez', () => {
  const env=setup(); ingest(env,[item(),item()]); env.batch.save(); env.batch.save();
  assert.equal(env.confirmations.length,0); assert.equal(env.savedCount(),1);
});

test('uma compra já salva cobre uma única ocorrência sem referência',()=>{
  const env=setup();
  env.context.Dashboard.existingTransactions=()=>[{id:'one',date:'2026-01-31',desc:'Compra',amount:25,type:'despesa',currency:'BRL',account:'C6'}];
  ingest(env,[item(),item(),item({descricao:'Outra loja'})]);env.batch.save();
  assert.deepEqual(env.saved().map(t=>t.desc),['Compra','Outra loja']);
});

test('erro de storage ou retorno zero mantém prévia e permite retentar sem sucesso falso', () => {
  for (const failure of ['zero','throw']) {
    const env = setup(); env.context.Dashboard.appendImported = () => { if (failure === 'throw') throw Error('quota'); return 0; };
    ingest(env,[item()]); env.batch.save();
    assert.equal(env.node('#modal-batch').classList.contains('hidden'), false);
    assert.match(env.notices.at(-1), /prévia foi mantida/i);
    assert.equal(env.node('#btn-batch-save').disabled, false);
  }
});

test('moedas e precisão são preservadas nos totais e commit, sem arredondar stablecoin', () => {
  const env = setup(); ingest(env,[item({ tipo: 'receita', valor: 25 }),item({ valor: 10 }),item({ moeda: 'USD', valor: 25 }),item({ moeda: 'USDC', valor: 0.000001 })]);
  assert.match(env.node('#batch-count').textContent, /BRL 15 · USD -25 · USDC -0.000001/);
  env.batch.save(); assert.deepEqual(env.saved().map((r) => r.amount), [25,10,25,0.000001]);
});

test('alterar moeda antes ou depois da segunda leitura permite inclusão direta sem selo de conferência', async () => {
  for (const before of [true,false]) {
    const env = withDocument([item()]);
    if (!before) await env.read();
    env.node('#batch-cur').value = 'USD'; env.node('#batch-cur').fire('change');
    if (before) await env.read();
    assert.equal(env.node('#batch-verification').classList.contains('is-verified'), false);
    assert.equal(env.node('#btn-batch-save').disabled, false);
    env.batch.save(); assert.equal(env.confirmations.length,0); assert.equal(env.saved()[0].currency, 'USD');
  }
});

test('projeções ficam fora por padrão; opt-in mantém datas reais em uma inclusão', () => {
  const env = setup(); ingest(env,[item({ parcela: '3/4' })]);
  assert.match(env.node('#batch-count').textContent, /1 de 4 selecionadas/);
  projections(env); env.batch.save(); assert.equal(env.confirmations.length,0);
  assert.deepEqual(env.saved().map((r) => r.date), ['2025-11-30','2025-12-31','2026-01-31','2026-02-28']);
  assert.equal(new Set(env.saved().map((r) => r.groupId)).size, 1);
});

test('projeções sem data de base observada permanecem fora mesmo com opt-in', async () => {
  const env = withDocument([item({ valor: 10 }),item({ data: '', valor: 20, parcela: '2/3' })]);
  await env.read(); projections(env); env.batch.save(); env.confirm();
  assert.equal(env.saved().length, 2); assert.equal(env.saved()[1].dateEstimated, true);
  assert.match(env.node('#batch-review-summary').textContent, /projeção\(ões\) sem data válida ficaram fora/);
});

test('resposta tardia de primeira ou segunda leitura é descartada após cancelamento', async () => {
  for (const phase of [1,2]) {
    let finish, calls = 0;
    const env = setup({ fetch: async (_, request) => {
      calls++; if (calls === phase) return new Promise((resolve) => { finish = resolve; });
      return response({ itens: [item()], coverage: complete(), partial: false });
    } });
    const pending = env.batch.fromPhotos([{ name: 'foto.png', size: 10 }]); await new Promise(setImmediate);
    env.batch.close(); env.batch.open(); finish(response(phase === 1 ? { itens: [item()] } : verified([item()]))); await pending;
    env.batch.save(); assert.equal(env.savedCount(), 0);
    assert.match(env.notices.at(-1), /Nenhum lançamento válido/);
  }
});

test('autenticação 502 não é repetida como erro de IA e nenhum retorno escreve dados', async () => {
  let calls = 0;
  const env = setup({ fetch: async () => { calls++; return response({ error: 'auth_indisponivel' },502); } });
  await env.batch.fromPhotos([{ name: 'foto.png', size: 10 }]);
  assert.equal(calls,1); assert.match(env.node('#batch-status').textContent,/verificar sua sessão/); assert.equal(env.savedCount(),0);
});

test('índices da segunda leitura sobrevivem a item inválido excluído e parcelas expandidas', async () => {
  const originals = [item({ valor: -1 }),item({ valor: 20, parcela: '2/3' }),item({ valor: 40 })];
  const env = withDocument(originals,{status:'attention',items:[{index:0,status:'attention',reasons:['Inválido']},{index:1,status:'verified',reasons:[]},{index:2,status:'attention',reasons:['Último item']} ]});
  await env.read(); assert.match(env.node('#batch-verification-counts').textContent,/1 conferido\(s\) em duas leituras/);
  env.batch.save(); env.confirm(); assert.deepEqual(env.saved().map((r)=>[r.amount,r.installment]),[[20,'2/3'],[40,null]]);
});

test('índices malformados nunca dão selo, mas um único aceite permite incluir dados válidos', async () => {
  for (const changes of [{checkedCount:0},{items:[{index:1,status:'verified',reasons:[]}]},{issues:['Total não confirmado']}]) {
    const env=withDocument([item()],changes); await env.read();
    assert.equal(env.node('#batch-verification').classList.contains('is-verified'),false);
    env.batch.save(); env.confirm(); assert.equal(env.saved().length,1);
  }
});

test('Excel usa leitura local e não alega segunda conferência, com avisos no resumo global', async () => {
  let calls=0;
  const env=setup({fetch:async()=>{calls++;},Importer:{readForBatch:async()=>[{date:'2026-01-31',desc:'Planilha',amount:25,type:'despesa',currency:'BRL',category:'Essencial'}]}});
  await env.batch.fromFiles([{name:'dados.xlsx',size:10}]);
  assert.equal(calls,0); assert.match(env.node('#batch-verification-note').textContent,/sem IA/);
  env.batch.save(); env.confirm(); assert.equal(env.saved().length,1);
});
