const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),crypto=require('node:crypto');
test('diagnóstico restrito consulta o modelo fixo sem arquivo, geração nem retorno do segredo',async()=>{
 const file=require.resolve('../api/receipt-worker.js'),calls=[];
 const env={RECEIPT_WORKER_SECRET:'synthetic',OPENAI_API_KEY:'OPENAI_API_KEY="sk-synthetic"',OPENAI_KEYZAO:'unused'};
 let status=200;
 const ctx={module:{exports:{}},Buffer,process:{env},require:require('node:module').createRequire(file),AbortSignal,
  fetch:async(url,options)=>{calls.push({url,options});return Response.json({id:require('../server/document-reader.cjs').MODEL,
   error:{code:'invalid_api_key',message:'sensitive provider text'}},{status});}};
 vm.runInNewContext(fs.readFileSync(file,'utf8'),ctx);
 async function run(authorization='Bearer synthetic'){
  const res={setHeader(){},status(n){this.code=n;return this;},json(value){this.value=JSON.parse(JSON.stringify(value));}};
  await ctx.module.exports({method:'POST',headers:{authorization},body:{action:'provider-status'}},res);
  return res;
 }
 assert.equal((await run('Bearer unauthorized')).code,401);
 assert.equal(calls.length,0);
 for(const [code,state] of [[200,'available'],[401,'invalid_key'],[403,'restricted'],[404,'model_unavailable'],[502,'unavailable']]){
  status=code;
  assert.deepEqual((await run()).value,{state,source:'primary'});
 }
 assert.equal(calls.length,5);
 for(const {url,options} of calls){
  assert.equal(url,'https://api.openai.com/v1/models/'+require('../server/document-reader.cjs').MODEL);
  assert.equal(options.method,'GET');assert.equal(options.body,undefined);
  assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer sk-synthetic');
 }
 env.OPENAI_API_KEY='masked...';
 assert.deepEqual((await run()).value,{state:'format',source:'primary'});
 assert.equal(calls.length,5);
});
test('diagnóstico da fila rejeita usuários e assinaturas do agendador e filtra respostas',async()=>{
 const {verifyWake,readJobRequest}=await import('../supabase/functions/receipt-jobs/core.mjs');
 const key='synthetic',calls=[];let serve,answer={state:'available',source:'primary',debug:'private'};
 const code=fs.readFileSync(require.resolve('../supabase/functions/receipt-jobs/index.ts'),'utf8').replace(/^import[^\n]+\n/,'');
 vm.runInNewContext(code,{Deno:{env:{get:()=>undefined},serve:handler=>{serve=handler;}},Response,AbortSignal,readJobRequest,verifyWake,
  createBackend:()=>({workerToken:async()=>key,reconcilePhoto:async(...args)=>{calls.push(args);return {state:'ok'};}}),fetch:async(url,options)=>{calls.push({url,options});return Response.json(answer);}});
 function run(scope,body={action:'provider-status',extra:'ignore'}){
  const stamp=Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
  const signature=crypto.createHmac('sha256',key).update(scope+'.'+stamp).digest('hex');
  return serve(new Request('https://test.invalid',{method:'POST',headers:{authorization:'Bearer synthetic','x-receipt-wake':stamp+'.'+signature},
    body:JSON.stringify(body)}));
 }
 assert.equal((await run('receipt-wake')).status,401);
 assert.equal(calls.length,0);
 assert.deepEqual(await (await run('receipt-provider-status')).json(),{state:'available',source:'primary'});
 assert.equal(calls[0].url,'https://financas-yg.vercel.app/api/receipt-worker');
 assert.deepEqual(JSON.parse(calls[0].options.body),{action:'provider-status'});
 answer={state:'secret',source:'primary'};
 assert.equal((await run('receipt-provider-status')).status,503);
 // An operator signature binds action, job and snapshot. No client-supplied entries.
 const id=crypto.randomUUID(),snapshot='b'.repeat(64);
 const preview={action:'preview-photo-statement',id},apply={action:'reconcile-photo-statement',id,snapshot,transactions:[{}]};
 const scope=preview.action+'.'+id,applyScope=apply.action+'.'+id+'.'+snapshot;
 calls.length=0;
 assert.equal((await run('receipt-wake',preview)).status,401);
 assert.equal((await run(scope,{...preview,id:crypto.randomUUID()})).status,401);
 assert.equal((await run(scope,apply)).status,401);
 assert.equal((await run(applyScope,{...apply,snapshot:'c'.repeat(64)})).status,401);
 assert.equal((await run(applyScope,{...apply,snapshot:null})).status,400);
 assert.equal(calls.length,0);
 assert.equal((await run(scope,preview)).status,200);
 assert.equal((await run(applyScope,apply)).status,200);
 assert.deepEqual(calls,[[id,'preview',undefined],[id,'apply',snapshot]]);
});
