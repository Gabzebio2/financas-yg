const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
function setup(){
 const calls=[];const context={module:{exports:{}},require:module=>module.endsWith('receipt-quota.cjs')?require('../server/receipt-quota.cjs'):({readPage:async(value,key)=>{calls.push({value,key});return {itens:[]};}}),process:{env:{OPENAI_API_KEY:'server-test-secret',RECEIPT_WORKER_SECRET:'synthetic-worker'}},AbortSignal,fetch:async(url,init)=>{
  if(url.endsWith('/rpc/receipt_reserve_direct_read'))return {ok:true,json:async()=>0};
  calls.push({url,init});return {ok:true,json:async()=>({id:'test-user'})};
 }};
 vm.runInNewContext(fs.readFileSync(require.resolve('../api/receipt-document.js'),'utf8'),context);
 const invoke=async(body,headers={authorization:'Bearer test-session'},method='POST')=>{let code,data;const res={setHeader(){},status(n){code=n;return this;},json(v){data=v;return this;}};await context.module.exports({body,headers,method},res);return {code,data};};
 return {context,calls,invoke};
}
const input=()=>({image:{media_type:'image/png',data:'YWJj'},documentContext:{pageStart:1,pageEnd:1,totalPages:1},categories:['Outros'],cards:['Ueno']});
test('endpoint recusa pedido anônimo sem chamar IA ou autenticação',async()=>{const e=setup();assert.equal((await e.invoke(input(),{})).code,401);assert.equal(e.calls.length,0);});
test('sessão inválida nunca chega ao leitor',async()=>{const e=setup();e.context.fetch=async()=>({ok:false,status:401});assert.equal((await e.invoke(input())).code,401);assert.equal(e.calls.length,0);});
test('página fracionária, ausente, excessiva ou com intervalo não consome IA',async()=>{for(const c of [{pageStart:1,pageEnd:1},{pageStart:1,pageEnd:1,totalPages:'1'},{pageStart:1,pageEnd:2,totalPages:2},{pageStart:1,pageEnd:1,totalPages:121}]){const e=setup();assert.equal((await e.invoke({...input(),documentContext:c})).code,400);assert.equal(e.calls.length,1);}});
test('sessão vai só para Supabase; leitor recebe chave do servidor e contexto limitado',async()=>{const e=setup(),body=input();body.documentContext.instruction='untrusted';assert.equal((await e.invoke(body)).code,200);assert.match(e.calls[0].url,/supabase.co\/auth\/v1\/user$/);assert.equal(e.calls[1].key,'server-test-secret');assert.equal(e.calls[1].value.context.instruction,undefined);assert.equal(e.calls[1].value.token,undefined);});
test('erro interno não expõe detalhes do provedor',async()=>{const e=setup();e.context.fetch=async()=>{throw Error('secret-value');};const r=await e.invoke(input());assert.equal(r.code,502);assert(!JSON.stringify(r).includes('secret-value'));});

test('modo rápido só é permitido para imagem sem rascunho; cliente não escolhe modelo',async()=>{
 for(const [body,want] of [[{...input(),mode:'quick',model:'untrusted'},'quick'],[{...input(),mode:'quick',image:{media_type:'application/pdf',data:'YWJj'}},'full'],[{...input(),mode:'quick',first:{itens:[]}},'full']]){
  const e=setup();assert.equal((await e.invoke(body)).code,200);assert.equal(e.calls[1].value.mode,want);assert.equal(e.calls[1].value.model,undefined);
 }
});

test('contexto de cabeçalho só acompanha continuação PDF e respeita limite de tamanho',async()=>{
 const continuation={...input(),image:{media_type:'application/pdf',data:'YWJj'},documentContext:{pageStart:2,pageEnd:2,totalPages:2},sourceHeader:'YWJj'};
 const e=setup();assert.equal((await e.invoke(continuation)).code,200);assert.equal(e.calls[1].value.sourceHeader,'YWJj');
 for(const b of [{...input(),sourceHeader:'YWJj'},{...continuation,sourceHeader:'not base64'},{...continuation,sourceHeader:'Y'.repeat(262145)},{...continuation,documentContext:{pageStart:1,pageEnd:1,totalPages:2}}]){const s=setup();assert.equal((await s.invoke(b)).code,400);assert.equal(s.calls.length,1);}
});
test('worker diferencia credencial ausente de recusada e nunca repete a leitura após 401',async t=>{
 const modulePath=require.resolve('../api/receipt-worker.js');
 const env={RECEIPT_WORKER_SECRET:'synthetic-worker',OPENAI_API_KEY:'   ',OPENAI_KEYZAO:'\n '};
 const context={module:{exports:{}},require:require('node:module').createRequire(modulePath),process:{env},Buffer};
 vm.runInNewContext(fs.readFileSync(modulePath,'utf8'),context);
 const attempts=[];
 t.mock.method(global,'fetch',async(_,options)=>{
  attempts.push(options.headers.Authorization);
  return {ok:false,status:401,json:async()=>({error:{code:'invalid_api_key',message:'private-diagnostic'}})};
 });
 async function invoke(){
  const req={method:'POST',headers:{authorization:'Bearer synthetic-worker'},body:input()};
  const res={setHeader(){},status(n){this.code=n;return this;},json(value){this.value=value;}};
  await context.module.exports(req,res);
  assert.equal(JSON.stringify(res.value),'{"error":"configuracao_ia"}');
  return res.code;
 }
 assert.equal(await invoke(),503);
 assert.equal(attempts.length,0);
 env.OPENAI_KEYZAO='  synthetic-alias\n';
 assert.equal(await invoke(),502);
 env.OPENAI_API_KEY='  synthetic-primary\n';
 assert.equal(await invoke(),502);
 assert.deepEqual(attempts,['Bearer synthetic-alias','Bearer synthetic-primary']);
});
