const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../js/receipt-jobs.js'),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function setup(initial=[],seen=new Map()){
 const nodes=new Map(),events=new Map(),requests=[],opened=[],confirmations=[];let user='owner',folder='folder',jobs=initial,listFailure=false,discardFailure=false;
 function node(id){if(!nodes.has(id)){const listeners=new Map(),classes=new Set();let html='';nodes.set(id,{open:false,textContent:'',writes:0,attributes:{},classList:{toggle(c,b){b?classes.add(c):classes.delete(c);},contains:c=>classes.has(c)},get innerHTML(){return html;},set innerHTML(s){html=s;this.writes++;},setAttribute(k,v){this.attributes[k]=v;},querySelector:s=>node(s),addEventListener(n,f){listeners.set(n,[...(listeners.get(n)||[]),f]);},async fire(n,e={}){for(const f of listeners.get(n)||[])await f({target:this,currentTarget:this,...e});},showModal(){this.open=true;},close(){this.open=false;}});}return nodes.get(id);}
 const ctx=vm.createContext({console,AbortSignal,fmtMoney:(v,c)=>v+' '+c,crypto:require('node:crypto').webcrypto,window:{addEventListener(){}},document:{visibilityState:'visible',querySelector:node,addEventListener:(n,f)=>events.set(n,f)},setTimeout:()=>1,clearTimeout(){},Cloud:{getSyncState:()=>({owner:user}),getToken:async()=>user?'token':null,syncNow:async()=>true},Dashboard:{getImportTargetId:()=>folder},Batch:{open:d=>opened.push(d)},escapeHtml:s=>String(s).replace(/</g,'&lt;').replace(/"/g,'&quot;'),toast(){},fetch:async(_,init)=>{const b=JSON.parse(init.body);requests.push(b);if(b.action==='list')return {ok:!listFailure,json:async()=>listFailure?{error:'service_unavailable'}:{jobs}};if(b.action==='get')return {ok:true,json:async()=>({job:jobs.find(j=>j.id===b.id),pages:[]})};return {ok:true,json:async()=>({})};}});
 ctx.localStorage={getItem:key=>seen.get(key)??null,setItem:(key,value)=>seen.set(key,value)};
 ctx.askConfirm=(title,text,callback)=>confirmations.push({title,text,callback});
 const originalFetch=ctx.fetch;ctx.fetch=async(url,opt)=>{const b=JSON.parse(opt.body);if(b.action==='discard'){requests.push(b);if(discardFailure)return {ok:false,json:async()=>({error:'service_unavailable'})};jobs=jobs.filter(j=>j.id!==b.id);return {ok:true,json:async()=>({discarded:true})};}return originalFetch(url,opt);};
 vm.runInContext(source+'\nthis.api=ReceiptJobs;',ctx);events.get('DOMContentLoaded')();
 return {node,requests,opened,confirmations,api:ctx.api,ctx,payoutsChanged:()=>events.get('fyg:payouts')(),setJobs:v=>jobs=v,setUser:v=>user=v,setFolder:v=>folder=v,fail:()=>listFailure=true,failDiscard:()=>discardFailure=true};
}
const job=(status='ready',id='test')=>({id,label:'Extrato fictício',status,uploaded:1,total_pages:2,first:2,second:1,expires_at:'2026-11-14',retry_count:0});
test('sino abre diálogo, conta pendências e mostra progresso, resultado e confirmação de inclusão',async()=>{
 const h=setup([job(),job('processing','p'),job('committed','c')]);await settle();
 assert.equal(h.node('#receipt-jobs').open,false);assert.equal(h.node('#receipt-notification-count').textContent,'2');
 await h.node('#hero-notifications').fire('click');assert.equal(h.node('#receipt-jobs').open,true);
 const html=h.node('[data-jobs-list]').innerHTML;assert.match(html,/Conferir e incluir/);assert.match(html,/conferência 1\/2/);assert.match(html,/Incluído na pasta/);
 await h.node('#receipt-notifications-close').fire('click');assert.equal(h.node('#receipt-jobs').open,false);
});
test('resultado abre prévia sem gravar; atualização igual não recria botões e perde foco',async()=>{
 const h=setup([job()]);await settle();const writes=h.node('[data-jobs-list]').writes;await h.api.refresh();assert.equal(h.node('[data-jobs-list]').writes,writes);
 await h.node('#hero-notifications').fire('click');await settle();
 const button={dataset:{action:'open',job:'test'}};await h.node('#receipt-jobs').fire('click',{target:{closest:()=>button}});
 assert.equal(h.node('#receipt-jobs').open,false);assert.equal(h.opened.length,1);assert.equal(h.opened[0].backgroundJob.job.id,'test');assert(!h.requests.some(r=>r.action==='commit'));
});
test('sino retoma somente páginas faltantes do arquivo original no mesmo envio',async()=>{
 const h=setup([job('uploading')]);await settle();
 const input=h.node('#receipt-resume-files');input.click=()=>{};h.ctx.atob=atob;
 const remaining=Buffer.from('page2'),hash=require('node:crypto').createHash('sha256').update(remaining).digest('hex');
 h.ctx.Receipt={async *prepareParts(file){for(const data of file.pages)yield {data:Buffer.from(data).toString('base64'),mediaType:'application/pdf'};}};
 const actions=[],fallback=h.ctx.fetch;
 h.ctx.fetch=async(u,opt)=>{
   const body=JSON.parse(opt.body);actions.push(body);
   if(body.action==='upload-manifest')return {ok:true,json:async()=>({status:'uploading',folder:'folder',missing:[{page_index:1,sha256:hash,byte_size:remaining.length,media_type:'application/pdf'}]})};
   return fallback(u,opt);
 };
 const click=()=>h.node('#receipt-jobs').fire('click',{target:{closest:()=>({dataset:{action:'resume',job:'test'}})}});
 assert.match(h.node('[data-jobs-list]').innerHTML,/Retomar envio/);
 await click();input.files=[{pages:['different']}];await input.fire('change');
 assert(!actions.some(x=>x.action==='upload'||x.action==='submit'));
 await click();input.files=[{pages:['page1','page2']}];await input.fire('change');
 assert.deepEqual(actions.filter(x=>x.action==='upload').map(x=>[x.id,x.index,x.data]),[['test',1,remaining.toString('base64')]]);
 assert.equal(actions.filter(x=>x.action==='submit').length,1);
 assert(!actions.some(x=>x.action==='create'||x.action==='commit'));
});
test('logout e troca de pasta limpam notificações e fecham o diálogo',async()=>{
 const h=setup([job()]);await settle();await h.node('#hero-notifications').fire('click');await settle();
 h.setUser(null);await h.api.refresh();assert.equal(h.node('#receipt-jobs').open,false);assert.equal(h.node('#receipt-notification-count').classList.contains('hidden'),true);assert.doesNotMatch(h.node('[data-jobs-list]').innerHTML,/Extrato fictício/);
 h.setUser('other');h.setFolder('other-folder');h.setJobs([]);await h.api.refresh();assert.match(h.node('[data-jobs-list]').innerHTML,/Tudo em dia/);
});
test('retomada de vídeo valida todos os hashes e a posição de cada trecho no envio original',async()=>{
 const source={name:'sintetico.mp4',type:'video/mp4'};
 const frames=['first','second','third'].map(s=>Buffer.from(s));
 const missing=[1,2].map(index=>({page_index:index,media_type:'image/jpeg',byte_size:frames[index].length,
   sha256:require('node:crypto').createHash('sha256').update(frames[index]).digest('hex')}));
 for(const mode of ['changed','mixed','closed','switch','ok']){
  const h=setup([{...job('uploading'),total_pages:3}]);await settle();
  await h.node('#hero-notifications').fire('click');await settle();
  const input=h.node('#receipt-resume-files'),panel=h.node('#receipt-jobs');input.click=()=>{};h.ctx.atob=atob;
  h.ctx.Receipt={isVideo:f=>f===source,async *prepareParts(file,{isCurrent,onProgress}){
   assert.equal(file,source);onProgress(32);
   assert.match(h.node('#receipt-jobs [data-jobs-progress]').textContent,/32%/);
   if(mode==='closed')panel.close();
   if(mode==='switch')h.setFolder('another');
   for(const [i,frame] of frames.entries()){
    if(!isCurrent())throw Error('context_changed');
    const data=mode==='changed'&&i===2?frames[0]:frame;
    yield {mediaType:'image/jpeg',data:data.toString('base64'),documentContext:{pageStart:i+1}};
   }
  }};
  const fallback=h.ctx.fetch;
  h.ctx.fetch=async(u,opt)=>{
   if(JSON.parse(opt.body).action==='upload-manifest')return {ok:true,json:async()=>({status:'uploading',folder:'folder',missing})};
   return fallback(u,opt);
  };
  await panel.fire('click',{target:{closest:()=>({dataset:{action:'resume',job:'test'}})}});
  input.files=mode==='mixed'?[source,{}]:[source];await input.fire('change');
  assert.deepEqual(h.requests.filter(r=>r.action==='upload').map(r=>[r.id,r.index,r.data]),mode==='ok'?
   [1,2].map(index=>['test',index,frames[index].toString('base64')]):[]);
  assert.equal(h.requests.filter(r=>r.action==='submit').length,mode==='ok'?1:0);
  assert(!h.requests.some(r=>r.action==='create'||r.action==='commit'));
 }
});
test('cancelamento durante o cálculo do hash de um vídeo impede a criação do envio',async()=>{
 const h=setup();await settle();h.ctx.atob=atob;h.ctx.Dashboard.getCats=()=>[];h.ctx.CARDS=[];
 let active=true;
 const task={label:'Vídeo',documentId:'document-1',part:{mediaType:'image/jpeg',data:'eA==',
   documentContext:{pageStart:1,pageEnd:1,totalPages:1}}};
 const action=h.api.submit([task],[],null,{photoAuto:true,isCurrent:()=>active});
 active=false;
 await assert.rejects(action,/context_changed/);
 assert(!h.requests.some(r=>r.action!=='list'));
});
test('documento confirmado em outro aparelho atualiza a pasta uma vez e pode ser aberto pelo sino',async()=>{
 const h=setup([]);await settle();let pulls=0,shown=[];
 h.ctx.Cloud.syncNow=async()=>{pulls++;return true;};h.ctx.Dashboard.showReceiptTransactions=id=>shown.push(id);
 h.setJobs([job('committed','old')]);await h.api.refresh();await h.api.refresh();
 assert.equal(pulls,1);assert.match(h.node('[data-jobs-list]').innerHTML,/Ver lançamentos/);
 await h.node('#hero-notifications').fire('click');await settle();
 await h.node('#receipt-jobs').fire('click',{target:{closest:()=>({dataset:{action:'view',job:'old'}})}});
 assert.deepEqual(shown,['old']);assert.equal(h.node('#receipt-jobs').open,false);assert(!h.requests.some(r=>r.action==='commit'));
});
test('inclusão remove contagem pendente; falha de consulta mantém resultado anterior e erro legível',async()=>{
 const h=setup([job()]);await settle();h.fail();await h.api.refresh();assert.match(h.node('[data-jobs-list]').innerHTML,/Conferir e incluir/);assert.match(h.node('#receipt-jobs [data-jobs-error]').textContent,/Não foi possível conectar/);
 const done=setup([job('committed')]);await settle();assert.equal(done.node('#receipt-notification-count').classList.contains('hidden'),true);assert.match(done.node('[data-jobs-list]').innerHTML,/Incluído na pasta/);
});

test('documento pronto pode ser excluído com confirmação e some do sino sem incluir transações',async()=>{
 const h=setup([job()]);await settle();assert.match(h.node('[data-jobs-list]').innerHTML,/Excluir documento/);
 await h.node('#hero-notifications').fire('click');await settle();const button={dataset:{action:'discard',job:'test'}};
 await h.node('#receipt-jobs').fire('click',{target:{closest:()=>button}});assert.equal(h.node('#receipt-jobs').open,false);assert.equal(h.confirmations.length,1);assert(!h.requests.some(r=>r.action==='discard'));
 await h.confirmations[0].callback();await settle();assert.equal(h.requests.filter(r=>r.action==='discard').length,1);assert(!h.requests.some(r=>r.action==='commit'));assert.doesNotMatch(h.node('[data-jobs-list]').innerHTML,/Extrato fictício/);assert.equal(h.node('#receipt-notification-count').classList.contains('hidden'),true);
});

test('confirmação antiga não exclui após mudar de pasta; erro de rede preserva o documento',async()=>{
 const h=setup([job()]);await settle();const button={dataset:{action:'discard',job:'test'}};
 await h.node('#receipt-jobs').fire('click',{target:{closest:()=>button}});h.setFolder('other');await h.confirmations[0].callback();assert(!h.requests.some(r=>r.action==='discard'));
 const fail=setup([job()]);await settle();fail.failDiscard();await assert.rejects(fail.api.discard('test'));assert.match(fail.node('[data-jobs-list]').innerHTML,/Extrato fictício/);
});

test('inclusão automática avisa no sino, mostra moeda original e marca como vista ao abrir',async()=>{
 const h=setup([{...job('committed'),photo_notice:{items:[{desc:'Café <loja>',type:'despesa',amount:8.78,currency:'USD'}],duplicates:1}}]);await settle();
 assert.equal(h.node('#receipt-notification-count').textContent,'1');
 const html=h.node('[data-jobs-list]').innerHTML;
 assert.match(html,/incluído automaticamente/);assert.match(html,/Café &lt;loja>/);assert.match(html,/8.78 USD/);
 assert.doesNotMatch(html,/Conferir e incluir/);
 await h.node('#hero-notifications').fire('click');await settle();
 assert.equal(h.node('#receipt-notification-count').classList.contains('hidden'),true);
});

test('exceções de foto ficam no histórico com motivos e sem cobrança depois de vistas',async()=>{
 const seen=new Map();
 const photo={...job('ready','photo'),photo_notice:{
  items:[{desc:'Café',amount:12,currency:'BRL',type:'despesa'}],
  pending:[{name:'Feira',reason:'Possível repetição'},{name:'Loja <teste>',reason:'Valor <incerto>'}],duplicates:1,excluded:2}};
 const h=setup([photo],seen);await settle();
 const badge=h.node('#receipt-notification-count'),panel=h.node('#receipt-jobs');
 assert.equal(badge.textContent,'1');assert.match(h.node('#receipt-notification-announcement').textContent,/Leitura concluída/);
 const html=h.node('[data-jobs-list]').innerHTML;
 assert.match(html,/doc-finished/);assert.doesNotMatch(html,/doc-attention|Ver pendência|para conferir|Conferir e incluir/);
 assert.match(html,/1 lançamento incluído automaticamente/);assert.match(html,/2 itens não incluídos automaticamente/);
 assert.match(html,/Possível repetição/);assert.match(html,/Loja &lt;teste> · Valor &lt;incerto>/);
 assert.match(html,/1 já registrado/);assert.match(html,/2 fora de receitas/);
 assert.match(html,/Corrigir itens \(opcional\)/);assert.match(html,/Ver lançamentos/);
 await h.node('#hero-notifications').fire('click');await settle();
 assert(badge.classList.contains('hidden'));assert.equal(h.node('#receipt-notification-announcement').textContent,'');
 await h.node('#receipt-notifications-close').fire('click');await h.api.refresh();assert(badge.classList.contains('hidden'));
 const again=setup([photo],seen);await settle();
 assert(again.node('#receipt-notification-count').classList.contains('hidden'));
 again.setFolder('second');await again.api.refresh();assert.equal(again.node('#receipt-notification-count').textContent,'1');
 await h.node('#hero-notifications').fire('click');await settle();
 await panel.fire('click',{target:{closest:()=>({dataset:{job:'photo',action:'open'}})}});
 assert.equal(h.opened[0].title,'Correção opcional da foto');assert(!h.requests.some(r=>r.action==='commit'));
});

test('abrir o sino durante a troca de conta não marca resultado antigo na nova conta',async()=>{
 const seen=new Map(),photo={...job('ready','old-job'),photo_notice:{items:[],pending:[{reason:'Leitura incompleta'}]}};
 const h=setup([photo],seen);await settle();h.setUser('second');h.setJobs([]);
 await h.node('#hero-notifications').fire('click');await settle();
 assert.equal(h.node('#receipt-jobs').open,true);assert.doesNotMatch(h.node('[data-jobs-list]').innerHTML,/old-job/);
 assert.deepEqual(JSON.parse(seen.get('fyg:photo-notices:second:folder')),[]);
});

test('foto sem inclusão não ganha atalho de lançamentos nem esconde erro ou documento manual',async()=>{
 const partial={...job('ready','photo'),photo_notice:{items:[],pending:[{reason:'Leitura incompleta'}]}};
 const h=setup([partial]);await settle();
 const html=h.node('[data-jobs-list]').innerHTML;
 assert.match(html,/Nenhum lançamento novo/);assert.match(html,/1 item não incluído automaticamente/);
 assert.match(html,/Leitura incompleta/);assert.doesNotMatch(html,/Ver lançamentos|Conferir e incluir/);
 await h.node('#hero-notifications').fire('click');await settle();
 h.setJobs([partial,job('ready','manual'),{...job('ready','old'),photo_notice:{problem:'A pasta precisa ser sincronizada.'}}]);
 await h.api.refresh();
 assert.equal(h.node('#receipt-notification-count').textContent,'2');
 assert.match(h.node('[data-jobs-list]').innerHTML,/Conferir e incluir/);
 assert.match(h.node('[data-jobs-list]').innerHTML,/A pasta precisa ser sincronizada/);
 h.setJobs([{...partial,status:'committed',photo_corrected_count:1}]);await h.api.refresh();
 assert.match(h.node('[data-jobs-list]').innerHTML,/após ajuste/);assert.doesNotMatch(h.node('[data-jobs-list]').innerHTML,/Corrigir itens/);
});

test('erros de leitura preservam o motivo e a retomada, sem solicitar aprovação ou exibir dados internos',async()=>{
 const reasons={chave_ia_recusada:/recusou a chave/,configuracao_ia:/não está configurada/,saldo_ia:/sem créditos/,
  tempo_ia:/tempo de leitura/,page_too_dense:/tamanho permitido/,resposta_incompleta:/leitura incompleta/,
  arquivo_indisponivel:/arquivo não está disponível/,arquivo_invalido:/envio original/,leitura_indisponivel:/serviço de leitura está indisponível/};
 const h=setup();await settle();await h.node('#hero-notifications').fire('click');await settle();
 for(const [error,reason] of Object.entries(reasons)){
  h.setJobs([{...job('error'),error,photo_notice:{pending:[{reason:'Conferir leitura'}]}}]);await h.api.refresh();
  const html=h.node('[data-jobs-list]').innerHTML;
  assert.match(html,reason);assert.match(html,/doc-attention/);assert.match(html,/Retomar leitura/);
  assert.doesNotMatch(html,/Corrigir itens|Conferir|pendência|incluído automaticamente/);
  assert.equal(h.node('#receipt-notification-count').textContent,'1');
 }
 h.setJobs([{...job('error'),error:'detalhe-interno',retry_count:3}]);await h.api.refresh();
 const html=h.node('[data-jobs-list]').innerHTML;
 assert.match(html,/Leitura interrompida/);assert.doesNotMatch(html,/detalhe-interno|Retomar leitura/);
});

test('sino da fatura soma somente os valores impressos e diferencia pagamentos de outros créditos',async()=>{
 const statement={rows:4,accountingMonth:'2026-10',expenseCents:7000,paymentCents:9000,refundCents:2000,creditCents:11300};
 const notice={included:12,statements:[statement]};
 const h=setup([{...job('committed'),document_notice:notice}]);await settle();
 const html=h.node('[data-jobs-list]').innerHTML;
 assert.match(html,/4 movimentos em outubro de 2026/);
 assert.match(html,/Despesas da fatura<\/dt><dd>70 BRL/);
 assert.match(html,/Pg recebido<\/dt><dd>90 BRL/);
 assert.match(html,/Créditos do cartão<\/dt><dd>20 BRL/);
 assert.match(html,/Despesas após créditos do cartão<\/dt><dd>50 BRL/);
 assert.match(html,/Outros recebimentos<\/dt><dd>3 BRL/);
});

test('importação desfeita admite reenvio e não abre parcelas antigas que haviam sido conciliadas',async()=>{
 const h=setup([{...job('committed'),document_notice:{undoneAt:'2026-11-07',included:3,matchedIds:['older'],printedIds:['older']}}]);
 await settle();const html=h.node('[data-jobs-list]').innerHTML;
 assert.match(html,/Importação desfeita/);assert.doesNotMatch(html,/Ver itens da fatura|Ver lançamentos/);
});

test('repasses atualizam o sino sem criar documentos e preservam as pendências ao abrir',async()=>{
 const h=setup([job()]);await settle();
 const list=h.node('[data-jobs-list]'),badge=h.node('#receipt-notification-count'),bell=h.node('#hero-notifications');
 let unread=2;
 h.ctx.fmtDate=paid=>paid.split('-').reverse().join('/');
 h.ctx.ElevenPayouts={notices(owner,folder,open){
  assert.equal(owner,'owner');assert.equal(folder,'folder');
  if(open)unread=0;
  return {unread,items:[{account:'Loja <A>',paid:'2026-12-20',cents:123456},{account:'Conta B',paid:'2026-12-18',cents:7}]};
 }};
 const count=h.requests.length;h.payoutsChanged();
 assert.equal(h.requests.length,count);
 assert.equal(badge.textContent,'3');assert.match(bell.attributes['aria-label'],/3 atualizações/);
 assert.match(h.node('#receipt-notification-announcement').textContent,/2 novos repasses/);
 assert.match(list.innerHTML,/Repasses recebidos/);assert.match(list.innerHTML,/Loja &lt;A>/);
 assert.match(list.innerHTML,/20\/12\/2026/);assert.match(list.innerHTML,/1\.234,56 USD/);assert.match(list.innerHTML,/0,07 USD/);
 assert.match(list.innerHTML,/Conferir e incluir/);
 const writes=list.writes;await bell.fire('click');await settle();
 assert.equal(unread,0);assert.equal(badge.textContent,'1');assert.equal(list.writes,writes);
 assert.doesNotMatch(h.node('#receipt-notification-announcement').textContent,/repasse/);
 assert(h.requests.every(({action})=>action==='list'));
});

test('repasses aparecem sem documentos, preservam erros e somem antes de abrir outra pasta ou conta',async()=>{
 const h=setup();await settle();
 const list=h.node('[data-jobs-list]'),badge=h.node('#receipt-notification-count');
 h.ctx.fmtDate=paid=>paid.split('-').reverse().join('/');
 h.ctx.ElevenPayouts={notices:(o,f,open)=>o==='owner'&&f==='folder'?
  {unread:open?0:1,items:[{account:'Loja A',paid:'2026-12-01',cents:101}]}:null};
 h.fail();await h.api.refresh();h.payoutsChanged();
 assert.match(h.node('#receipt-jobs [data-jobs-error]').textContent,/Não foi possível conectar/);
 assert.match(list.innerHTML,/Loja A/);assert.doesNotMatch(list.innerHTML,/Tudo em dia|data-job=|data-action=/);
 assert.equal(badge.textContent,'1');
 await h.node('#hero-notifications').fire('click');await settle();assert(badge.classList.contains('hidden'));
 h.setFolder('outra');h.payoutsChanged();assert.doesNotMatch(list.innerHTML,/Loja A/);assert(!h.node('#receipt-jobs').open);
 h.setFolder('folder');h.payoutsChanged();assert.match(list.innerHTML,/Loja A/);
 h.setUser('outra-conta');h.payoutsChanged();assert.doesNotMatch(list.innerHTML,/Loja A/);assert(badge.classList.contains('hidden'));
});
