const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=()=>import('../supabase/functions/receipt-jobs/core.mjs');
const id='30000000-0000-4000-8000-000000000002';
const tx={type:'despesa',desc:'Compra fictícia',amount:12.50,currency:'BRL',date:'2026-12-07',account:'Banco'};
const draft={reviewMode:'compared',itens:[{},{}],ledger:{missing:[]},
 photoPlan:{entries:[{tx},{reason:'Valor incompleto'}]}};
const complete={...draft,photoPlan:{entries:[{tx},{tx:{...tx,amount:14}}]}};
async function run({page={},response=draft,status=200,expired=false}={}){
 const {createBackend,digest}=await core(),bytes=new TextEncoder().encode('foto sintética'),calls=[];
 const p={job_id:id,page_index:0,media_type:'image/jpeg',object_path:'test',byte_size:bytes.length,
  sha256:await digest(bytes),lease_token:id,attempts:0,audit_retries:0,first_result:{itens:[]},context:{photoAuto:true},...page};
 const b=createBackend({url:'https://test.invalid',serviceKey:'mock',fetcher:async(raw,opt)=>{
  const u=new URL(raw),path=u.pathname;
  if(path.endsWith('/receipt_claim_auto_document'))return Response.json(null);
  if(path.endsWith('/receipt_claim'))return Response.json({page:p,categories:[],cards:[]});
  if(path.endsWith('/receipt_jobs'))return Response.json([]);
  if(path.includes('/storage/'))return new Response(bytes);
  if(path.endsWith('/receipt_worker_config'))return Response.json([{token:'fake'}]);
  if(path.endsWith('/receipt-worker')){
   assert.equal(JSON.parse(opt.body).first?.photoPlan,undefined);
   return Response.json(response,{status});
  }
  if(path.endsWith('/receipt_finish')||path.endsWith('/receipt_job_pages')){
   calls.push({url:u,body:JSON.parse(opt.body),method:opt.method});
   return Response.json(expired?[]:[{page_index:0}]);
  }
  if(path.endsWith('/receipt-jobs'))return Response.json({accepted:true});
  throw Error('unexpected '+path);
 }});
 await b.work();
 assert.equal(calls.length,1);
 return calls[0];
}
test('foto parcial pede uma única comparação antes de incluir, vinculada ao lote, página e reserva',async()=>{
 for(const expired of [true,false]){
  const {url,body,method}=await run({expired});
  assert.equal(method,'PATCH');
  assert.equal(url.searchParams.get('lease_token'),'eq.'+id);
  assert.equal(url.searchParams.get('job_id'),'eq.'+id);
  assert.equal(url.searchParams.get('page_index'),'eq.0');
  assert.equal(url.searchParams.get('audit_retries'),'eq.0');
  assert.equal(url.searchParams.get('result'),'is.null');
  assert.match(url.searchParams.get('lease_until'),/^gt\./);
  assert.equal(body.audit_retries,1);
  assert.equal(body.lease_token,null);
  assert.deepEqual(body.first_result,draft);
 }
});
test('comparação aceita linhas recuperadas sem misturar os dois resultados ou alterar um valor válido',async()=>{
 const page={audit_retries:1,first_result:draft};
 assert.deepEqual((await run({page,response:complete})).body.p_result,complete);
 for(const response of [draft,...[{amount:1},{desc:'Outra loja'}].map(change=>({...complete,photoPlan:{entries:[{tx:{...tx,...change}},{tx:{...tx,amount:14}}]}}))]){
  assert.deepEqual((await run({page,response})).body.p_result,draft);
 }
 const repeated={...draft,photoPlan:{entries:[{tx},{tx},{reason:'ilegível'}]}};
 assert.deepEqual((await run({page:{...page,first_result:repeated},response:complete})).body.p_result,repeated);
 assert.deepEqual((await run({page:{...page,attempts:2},response:{error:'tempo_ia'},status:502})).body.p_result,draft);
 assert.deepEqual((await run({page,response:{error:'page_too_dense'},status:502})).body.p_result,draft);
});
test('primeira etapa, foto completa, PDF e envio sem autorização automática respeitam o fluxo original',async()=>{
 assert.equal((await run({page:{first_result:null},response:{...draft,reviewMode:'automatic'}})).body.p_result.reviewMode,'pending');
 assert.deepEqual((await run({response:complete})).body.p_result,complete);
 for(const page of [{context:{}},{media_type:'application/pdf'}])assert.deepEqual((await run({page})).body.p_result,draft);
});
test('falha do provedor distingue chave recusada de configuração ausente sem propagar diagnóstico privado',async()=>{
 for(const [status,error] of [[502,'chave_ia_recusada'],[503,'configuracao_ia']]){
  const {body}=await run({status,response:{error:'configuracao_ia',details:'privado'}});
  assert.deepEqual(body,{p_job:id,p_index:0,p_lease:id,p_error:error});
 }
});
test('validação de datas protege lançamentos, parcelas e vencimentos contra ano zero',async()=>{
 const {cleanTransactions}=await core(),date='0000-01-01';
 assert.throws(()=>cleanTransactions([{...tx,date}]),/invalid_transaction/);
 assert.throws(()=>cleanTransactions([{...tx,seriesKey:'c6:v1:teste',installment:'1/2',purchaseDate:date}]),/invalid_transaction/);
 const [record]=cleanTransactions([{...tx,billDueDate:date,billClosingDate:date}]);
 assert.equal(record.billDueDate,undefined);
 assert.equal(record.billClosingDate,undefined);
});
test('quando a IA volta, apenas fotos automáticas interrompidas por autenticação na mesma pasta podem retomar',async()=>{
 const {createBackend,digest}=await core(),bytes=new TextEncoder().encode('amostra fictícia');
 const previous='10000000-0000-4000-8000-000000000001',user='10000000-0000-4000-8000-000000000002';
 const source={user_id:user,folder_id:'ficticia',created_at:'2026-12-17T17:00:00Z'};
 const photo={media_type:'image/jpeg',uploaded:true,auto:true,lease_token:null,error_code:'chave_ia_recusada'};
 const old={id:previous,...source,total_pages:1,receipt_job_pages:[photo]};
 for(const [row,ok,expected] of [[old,true,1],[old,false,0],[{...old,user_id:previous},true,0],
  [{...old,folder_id:'outra'},true,0],[{...old,total_pages:2},true,0],
  ...[{error_code:'tempo_ia'},{error_code:'saldo_ia'},{auto:false},{uploaded:false},{lease_token:id},
   {media_type:'application/pdf'}].map(change=>[{...old,receipt_job_pages:[{...photo,...change}]},true,0])]){
  const retries=[],filters=[];
  const p={job_id:id,page_index:0,media_type:'image/jpeg',object_path:'mock',byte_size:bytes.length,
   sha256:await digest(bytes),context:{photoAuto:true},first_result:null,lease_token:id};
  const b=createBackend({url:'https://test.invalid',serviceKey:'mock',fetcher:async(raw,opt)=>{
   const u=new URL(raw),path=u.pathname;
   if(path.endsWith('/receipt_claim_auto_document'))return Response.json(null);
   if(path.endsWith('/receipt_claim'))return Response.json({page:p,categories:[],cards:[]});
   if(path.endsWith('/receipt_jobs')){
    if(u.searchParams.has('created_at')){filters.push(u.searchParams);return Response.json([row]);}
    return Response.json(u.searchParams.has('status')?[source]:[]);
   }
   if(path.includes('/storage/'))return new Response(bytes);
   if(path.endsWith('/receipt_worker_config'))return Response.json([{token:'test'}]);
   if(path.endsWith('/receipt-worker'))return Response.json({provider:'openai',reviewMode:'automatic',itens:[]});
   if(path.endsWith('/receipt_finish'))return Response.json(ok);
   if(path.endsWith('/receipt_retry')){retries.push(JSON.parse(opt.body));return Response.json('queued');}
   return Response.json({accepted:true});
  }});
  await b.work();
  assert.equal(filters.length,ok?1:0);
  if(ok)for(const [k,v] of Object.entries({status:'eq.error',retry_count:'lt.2',user_id:'eq.'+user,folder_id:'eq.ficticia',
   extra_rows:'eq.[]',committed_transactions:'is.null',photo_notice:'is.null',document_auto:'eq.false'}))assert.equal(filters[0].get(k),v);
  assert.deepEqual(retries,expected?[{p_user:user,p_id:previous}]:[]);
 }
});
