"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// The existing route harness loads wa.authenticate and wa.rest in an isolated
// VM with synthetic credentials, an in-memory fetch and no real network.
const fixture = fs.readFileSync(path.join(__dirname,"whatsapp-api.test.cjs"),"utf8").split(/\r?\ntest\(/)[0];
const {harness, response, OWNER, OTHER} = new Function("require","__dirname",
  fixture+"\nreturn {harness,response,OWNER,OTHER};")(require,__dirname);
const id = "folder123";
const folder = { id, user_id:OWNER, profile:"pj", name:"  ElEvEn " };
const key = "rk_test_synthetic";
const target = OWNER + "/" + id;
const endpoint = "https://api.stripe.com/v1/balance";
function backend(options = {}) {
  const h = harness({
    env:{ STRIPE_TEST_TARGET:target, STRIPE_TEST_RESTRICTED_KEY:key, ...options.env },
    fetch:async call => {
      if (call.url.endsWith("/auth/v1/user")) return response({id:options.user || OWNER},options.authStatus || 200);
      if (call.url.includes("/rest/v1/pastas?")) return response(options.rows || [folder],options.dbStatus || 200);
      if (call.url === endpoint) {
        if (options.stripe) return options.stripe();
        return response({object:"balance",livemode:false,available:[{amount:12345678,currency:"brl"}]});
      }
      throw Error("Unexpected route");
    },
  });
  return {calls:h.calls, request:(headers = {},method = "GET") =>
    h.request("stripe-test",{method,headers:{"x-folder-id":id,...headers}})};
}

test("Stripe usa só a sessão do titular para ler metadados da Eleven e devolve apenas o estado do teste",async()=>{
  const h = backend();
  const result = await h.request();
  assert.equal(result.status,200);
  assert.equal(result.headers["cache-control"],"private, no-store");
  assert.deepEqual(result.body,{status:"connected"});
  assert.equal(h.calls.length,3);
  const [auth,db,stripe] = h.calls;
  const url = new URL(db.url);
  assert.equal(url.pathname,"/rest/v1/pastas");
  assert.equal(url.searchParams.get("user_id"),"eq."+OWNER);
  assert.equal(url.searchParams.get("id"),"eq."+id);
  assert.equal(url.searchParams.get("select"),"id,user_id,name:data->>name,profile:data->>profile");
  for (const call of [auth,db,stripe]) {
    assert.equal(call.method || "GET","GET");
    assert.equal(call.body,undefined);
    assert.equal(call.redirect,"error");
    assert.ok(call.signal instanceof AbortSignal);
  }
  assert.equal(auth.headers.Authorization,"Bearer synthetic-owner-session");
  assert.equal(db.headers.Authorization,auth.headers.Authorization);
  assert.equal(stripe.url,endpoint);
  assert.equal(stripe.headers.Authorization,"Bearer "+key);
  assert.deepEqual(Object.keys(stripe.headers),["Authorization"]);
  assert.equal(stripe.cache,"no-store");
});

test("Stripe rejeita escritas, visitante, sessão inválida, ID inválido e pasta de outro titular",async()=>{
  for(const method of ["HEAD","OPTIONS","POST","PATCH","PUT","DELETE"]){
    const h = backend(), result = await h.request({},method);
    assert.equal(result.status,405);
    assert.equal(result.headers.allow,"GET");
    assert.equal(h.calls.length,0);
  }
  const anonymous = backend();
  assert.equal((await anonymous.request({authorization:undefined})).status,401);
  assert.equal(anonymous.calls.length,0);
  for(const bad of [undefined,"folder&select=data","../folder",["folder123"],""]){
    const h = backend();
    assert.equal((await h.request({"x-folder-id":bad})).status,400);
    assert.equal(h.calls.length,1);
  }
  for(const [options,code] of [
    [{authStatus:401},401], [{authStatus:503},503], [{dbStatus:503},503],
    [{rows:[]},403], [{rows:[folder,folder]},403], [{rows:[{...folder,id:"other123"}]},403],
    [{rows:[{...folder,user_id:OTHER}]},403], [{rows:[{...folder,profile:"pf"}]},403],
    [{rows:[{...folder,name:"Eleven cópia"}]},403], [{user:OTHER,rows:[{...folder,user_id:OTHER}]},403],
    [{env:{STRIPE_TEST_TARGET:OWNER+"/other123"}},403],
  ]){
    const h = backend(options), result = await h.request();
    assert.equal(result.status,code);
    assert.deepEqual(Object.keys(result.body),["status"]);
    assert.equal(result.headers["cache-control"],"private, no-store");
    assert.ok(h.calls.every(c=>c.url!==endpoint));
  }
});

test("Stripe exige destino explícito e chave restrita de teste, sem fallback ou exposição de saldos e mensagens",async()=>{
  for(const env of [
    {STRIPE_TEST_TARGET:""},
    ...["","rk_test_","sk_test_synthetic","rk_live_synthetic","pk_test_synthetic","rk_test_a\nb"].map(
      value => ({STRIPE_TEST_RESTRICTED_KEY:value,STRIPE_SECRET_KEY:key})),
  ]){
    const h = backend({env}), result = await h.request();
    assert.equal(result.status,503);
    assert.deepEqual(result.body,{status:"setup_required"});
    assert.ok(h.calls.every(c=>c.url!==endpoint));
  }
  for(const stripe of [
    ()=>response({object:"balance",livemode:true}),
    ()=>response({object:"balance",livemode:0}),
    ()=>response({object:"balance"}),
    ()=>response({object:"customer",livemode:false}),
    ()=>response(null),
    ()=>response({error:key},403),
    ()=>response({error:key},429),
    ()=>({ok:true,status:200,json:async()=>{throw Error(key);}}),
    ()=>{throw Object.assign(Error(key),{name:"TimeoutError"});},
  ]){
    const h=backend({stripe}), result=await h.request();
    assert.ok(result.status>=500);
    assert.deepEqual(Object.keys(result.body),["status"]);
    assert.ok(["unavailable","setup_required"].includes(result.body.status));
    assert.equal(h.calls.length,3);
  }
});

const uiSource=fs.readFileSync(path.join(__dirname,"../js/stripe-test.js"),"utf8");
function panel(){
  const state={ds:{...folder},owner:"https://example.supabase.co|"+OWNER,owned:true,token:"synthetic-session"};
  const calls=[],handlers={},timers=new Set();
  const nodes={};
  const copied=[];
  for(const id of ["row","button","status","setup","target","copy"]){
    nodes[id]={hidden:id==="row"||id==="setup",textContent:id==="button"?"Testar conexão":"",
      addEventListener(event,fn){this[event]=fn;},select(){this.selected=true;}};
  }
  const context=vm.createContext({
    navigator:{clipboard:{writeText:async value=>copied.push(value)}},
    AbortController,document:{getElementById:id=>nodes[id.replace("stripe-test-","")],addEventListener:(event,fn)=>{handlers[event]=fn;}},
    Dashboard:{getImportTargetId:()=>state.ds?.id,currentDatasetName:()=>state.ds?.name,currentProfile:()=>state.ds?.profile},
    Cloud:{getFolderOwner:()=>state.owner,ownsFolder:()=>state.owned,getToken:()=>state.token},
    fetch:(url,init)=>new Promise((resolve,reject)=>calls.push({url,init,resolve,reject})),
    setTimeout:fn=>{timers.add(fn);return fn;},clearTimeout:fn=>timers.delete(fn),
  });
  const subject=vm.runInContext(uiSource+"\nStripeTest;",context);
  const render=()=>subject.render(state.ds);
  return {state,nodes,render,calls,timers,handlers,click:nodes.button.click,copied};
}
test("configuração inicial da Eleven permite copiar somente o destino atual sem consultar a Stripe",async()=>{
  const h=panel();h.render();
  assert.equal(h.nodes.setup.hidden,false);
  await h.nodes.copy.click();
  assert.deepEqual(h.copied,[target]);
  h.state.owner=null;
  await h.nodes.copy.click();
  assert.equal(h.copied.length,1);
  assert.equal(h.nodes.target.value,"");
  assert.equal(h.calls.length,0);
});
test("o painel só testa a Eleven empresarial vinculada e apenas por clique, sem receber chave ou exibir valores",async()=>{
  const h=panel(), {nodes,state}=h;
  for(const ds of [null,{...folder,profile:"pf"},{...folder,name:"Eleven duplicada"}]){
    state.ds=ds;h.render();assert.equal(nodes.row.hidden,true);
  }
  state.ds=folder;state.owned=false;h.render();assert.equal(nodes.row.hidden,true);
  state.owned=true;h.render();assert.equal(nodes.row.hidden,false);
  assert.equal(h.calls.length,0);
  const pending=h.click();
  h.render();
  const call=h.calls[0];
  assert.equal(h.calls.length,1);
  assert.equal(call.url,"/api/stripe-test");
  assert.equal(call.init.method,"GET");
  assert.equal(call.init.headers.Authorization,"Bearer "+state.token);
  assert.equal(call.init.headers["x-folder-id"],id);
  assert.equal(call.init.cache,"no-store");
  assert.equal(call.init.redirect,"error");
  call.resolve(response({status:"connected",amount:12345678}));
  await pending;
  assert.match(nodes.status.textContent,/confirmada/);
  assert.doesNotMatch(nodes.status.textContent,/12345678/);
  assert.equal(nodes.setup.hidden,true);
  assert.equal(h.timers.size,0);
  assert.doesNotMatch(uiSource,/rk_test_|STRIPE_TEST_RESTRICTED_KEY|api\.stripe\.com|localStorage|sessionStorage/);
});
test("o painel identifica a configuração sem copiar erros externos e limpa o destino ao sair",async()=>{
  const h=panel();h.render();
  const pending=h.click();
  h.calls[0].resolve(response({status:"setup_required",message:key},503));
  await pending;
  assert.equal(h.nodes.setup.hidden,false);
  assert.equal(h.nodes.target.value,target);
  h.nodes.target.click();assert.equal(h.nodes.target.selected,true);
  assert.doesNotMatch(h.nodes.status.textContent,/synthetic/);
  h.state.owner=null;h.handlers["fyg:cloudstate"]();
  assert.equal(h.nodes.row.hidden,true);
  assert.equal(h.nodes.target.value,"");
  assert.equal(h.nodes.status.textContent,"");
});
test("cancelamento, saída, troca de conta ou pasta e timeout invalidam inclusive respostas atrasadas",async()=>{
  for(const reason of ["cancel","home","account","folder","unlink","timeout"]){
    const h=panel();h.render();
    const pending=h.click();
    if(reason==="cancel")await h.click();
    if(reason==="home")h.handlers["fyg:screen"]({detail:{id:"screen-home"}});
    if(reason==="account"){h.state.owner="https://example.supabase.co|"+OTHER;h.handlers["fyg:cloudstate"]();}
    if(reason==="folder"){h.state.ds={...folder,id:"other123"};h.render();}
    if(reason==="unlink"){h.state.owned=false;h.handlers["fyg:cloudstate"]();}
    if(reason==="timeout")[...h.timers][0]();
    assert.ok(h.calls[0].init.signal.aborted,reason);
    assert.equal(h.nodes.button.textContent,"Testar conexão");
    assert.equal(h.timers.size,0);
    const next=reason==="cancel"?h.click():null;
    const before=h.nodes.status.textContent;
    h.calls[0].resolve(response({status:"connected"}));
    await pending;
    assert.equal(h.nodes.status.textContent,before,reason);
    if(next){
      assert.equal(h.calls[1].init.signal.aborted,false);
      h.calls[1].reject(Error(key));await next;
      assert.doesNotMatch(h.nodes.status.textContent,/synthetic/);
    }
  }
});
