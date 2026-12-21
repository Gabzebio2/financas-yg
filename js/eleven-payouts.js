'use strict';
const ElevenPayouts = (() => {
  const base = 'https://mhgagjhwsjjjwwvopjgu.supabase.co';
  const key = 'sb_publishable_fB3B_MW3VgJBcJpUbN1wvg_1Glbr2r5';
  const usd = new Intl.NumberFormat('pt-BR',{style:'currency',currency:'USD'});
  const money = cents => usd.format(cents/100);
  const dateBR = iso => iso.split('-').reverse().join('/');
  const shift = (iso,days) => new Date(Date.parse(iso+'T12:00:00Z')+days*86400000).toISOString().slice(0,10);
  function weeks(data) {
    const totals = new Map();
    for (const item of data.credits) {
      const day = new Date(item.paid+'T12:00:00Z').getUTCDay();
      const monday = shift(item.paid,-((day+6)%7));
      if (!totals.has(monday)) totals.set(monday,{cents:0, accounts:new Map()});
      const week = totals.get(monday);
      week.cents += item.cents;
      const name = data.routes[item.alias] || 'ELEVENN '+item.alias+' · sem vínculo';
      if (!week.accounts.has(name)) week.accounts.set(name,{cents:0,entries:[]});
      const account = week.accounts.get(name);
      account.cents += item.cents;
      account.entries.push(item);
    }
    return new Map([...totals].sort(([a],[b])=>b.localeCompare(a)));
  }
  const manifest = {
    timeZone:'America/Asuncion',runtimeVersion:'V8',exceptionLogging:'NONE',
    dependencies:{enabledAdvancedServices:[{userSymbol:'Gmail',serviceId:'gmail',version:'v1'}]},
    oauthScopes:['https://www.googleapis.com/auth/gmail.metadata','https://www.googleapis.com/auth/script.scriptapp',
      'https://www.googleapis.com/auth/script.external_request'],
    urlFetchWhitelist:[base+'/rest/v1/rpc/eleven_email_receive']
  };
  if (typeof document==='undefined') return {weeks,manifest};
  const el = id => document.getElementById('eleven-'+id);
  const emit = () => document.dispatchEvent(new Event('fyg:payouts'));
  let view=null, pending=null, timer, secretTimer, data=null, periods=new Map(), seen=new Set();
  const msg = s => { el('msg').textContent=s; };
  const seenKey = () => 'fyg:eleven-notices:'+view.owner+':'+view.folder;
  function current() {
    if (document.getElementById('screen-dash').classList.contains('hidden') ||
        Dashboard.currentProfile()!=='pj' || Dashboard.currentDatasetName()?.trim().toUpperCase()!=='ELEVEN') return null;
    const folder=Dashboard.getImportTargetId(), owner=Cloud.getFolderOwner();
    if (!owner?.startsWith(base+'|') || owner!==Cloud.getSyncState().owner || !Cloud.ownsFolder(folder) ||
        !/^[a-z0-9]{6,40}$/.test(folder || '')) return null;
    return {folder,owner};
  }
  const same = (a,b) => a?.owner===b?.owner && a?.folder===b?.folder;
  const valid = v => v && v===view && same(v,current());
  function notices(owner,folder,open) {
    if (!data || !same(view,{owner,folder}) || !valid(view)) return null;
    const entries=data.credits;
    if (open) {
      seen=new Set(entries.map(x=>x.id));
      try { localStorage.setItem(seenKey(),JSON.stringify([...seen])); } catch {}
    }
    const unseen=entries.filter(x=>!seen.has(x.id));
    return {unread:unseen.length,items:entries.slice(0,5).map(x=>({
      account:data.routes[x.alias] || 'ELEVENN '+x.alias,paid:x.paid,cents:x.cents
    }))};
  }
  function clearSecret() {
    clearTimeout(secretTimer);
    el('key').value='';
    el('secret').hidden=true;
  }
  function toggle(open) {
    el('options').hidden=!open;
    el('config').setAttribute('aria-expanded',String(open));
    el('config').textContent=open?'Fechar':data?.active?'Gerenciar':'Conectar Gmail';
    if (!open) { clearSecret(); el('manual').hidden=true; el('manual').value=''; }
  }
  function render(ds) {
    const next=ds===null?null:current();
    if (same(next,view)) return;
    pending?.abort();
    pending=null; clearTimeout(timer);
    view=next;data=null;periods.clear();seen.clear();
    el('payouts').hidden=!view;
    el('report').hidden=el('disconnect').hidden=true;
    el('start').open=false;
    for (const id of ['week','lines','routes','account','total']) el(id).replaceChildren();
    el('alias').value='';msg('');toggle(false);
    el('status').textContent='Mercury · Gmail';
    emit();
    if (!view) return;
    try { seen=new Set(JSON.parse(localStorage.getItem(seenKey())||'[]')); } catch {}
    request();
  }
  function node(tag,text) {
    const n=document.createElement(tag);
    if(text!==undefined)n.textContent=text;
    return n;
  }
  function report() {
    const w=periods.get(el('week').value);
    el('report').hidden=!w;
    if (!w) return;
    el('total').textContent=money(w.cents);
    el('lines').replaceChildren();
    for (const [name,group] of [...w.accounts].sort((a,b)=>b[1].cents-a[1].cents)) {
      const row=node('li'), label=node('div');
      label.append(node('strong',name),node('small',group.entries.map(x=>dateBR(x.paid)+(group.entries.length>1?' · '+money(x.cents):'')).join(' / ')));
      row.append(label,node('strong',money(group.cents)));
      el('lines').append(row);
    }
  }
  function draw(previous) {
    const last=data.checked && new Date(data.checked);
    const delayed=last && Date.now()-last.getTime()>3*3600000;
    const stamp=last?.toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});
    el('status').textContent=data.active?(delayed?'Confira o script · última consulta em ':'Gmail conectado · ')+stamp:
      data.pending?'Aguardando ativação no Google':'Mercury · Avisos de crédito em USD';
    el('disconnect').hidden=!data.pending&&!data.active;
    if(!data.pending)clearSecret();
    toggle(!el('options').hidden);
    const choice=el('account').value;
    if(JSON.stringify(data.accounts)!==JSON.stringify(previous?.accounts)) {
      el('account').replaceChildren(new Option('Selecione a conta',''),...data.accounts.map(a=>new Option(a,a)));
      if(data.accounts.includes(choice))el('account').value=choice;
    }
    el('no-accounts').hidden=!!data.accounts.length;
    el('map').hidden=!data.accounts.length;
    const names=new Set([...data.credits.map(x=>x.alias),...Object.keys(data.routes)]);
    el('routes').replaceChildren();
    let missing=0;
    for (const alias of [...names].sort()) {
      const account=data.routes[alias], item=node('li'), name=node('div');
      if(!account)missing++;
      name.append(node('strong',alias),node('small',account || 'Escolha a conta uma única vez'));
      const button=node('button',account?'Alterar':'Vincular');
      button.type='button';button.className='btn btn-ghost btn-sm';
      button.addEventListener('click',()=>{
        el('alias').value=alias;
        el('account').value=account||'';
        el('account').focus();
      });
      item.append(name,button);el('routes').append(item);
    }
    if(!el('config').hidden && el('options').hidden && missing) el('config').textContent='Vincular contas ('+missing+')';
    const selected=el('week').value, oldLatest=periods.keys().next().value;
    periods=weeks(data);
    el('week').replaceChildren(...[...periods.keys()].map(d=>new Option(dateBR(d)+' a '+dateBR(shift(d,6)),d)));
    if (selected!==oldLatest && periods.has(selected)) el('week').value=selected;
    report();emit();
  }
  async function request(action='list',extra={}) {
    const target=view;
    if (!valid(target)) return;
    if (pending && action==='list') return;
    if (pending?.writing) return;
    pending?.abort();clearTimeout(timer);
    const task=new AbortController();
    pending=task;task.writing=action!=='list';
    const stop=setTimeout(()=>task.abort(),16000);
    const fresh=()=>pending===task&&valid(target);
    try {
      const token=Cloud.getToken();
      if (!token) throw Error();
      if (task.writing)msg('Salvando…');
      const r=await fetch(base+'/rest/v1/rpc/eleven_email_panel',{
        method:'POST',redirect:'error',cache:'no-store',credentials:'omit',signal:task.signal,
        headers:{apikey:key,Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:JSON.stringify({p_folder:target.folder,p_action:action,...extra})
      });
      if (!r.ok) throw Error();
      const result=await r.json();
      if (!fresh() || task.signal.aborted) return;
      const previous=data;
      const {code,...next}=result;
      data=next;
      if (action==='map') { el('alias').value='';el('account').value=''; }
      draw(previous);
      if (action==='pair' && !el('options').hidden && /^[0-9a-f]{64}$/.test(code)) {
        clearSecret();el('key').value=code;el('secret').hidden=false;
        secretTimer=setTimeout(clearSecret,1800000);
        el('copy').focus();
      }
      msg(action==='map'?'Conta vinculada.':action==='stop'?'Conexão revogada. O histórico foi mantido.':'');
    } catch {
      if (fresh())msg('Não foi possível '+(task.writing?'salvar a alteração':'consultar os repasses')+'. Confira a conexão e a sincronização desta pasta.');
    } finally {
      clearTimeout(stop);
      if (pending===task) {
        pending=null;
        if(valid(target)) timer=setTimeout(()=>{if(!document.hidden)request();},data?.pending?15000:120000);
      }
    }
  }
  async function copy(kind) {
    const v=view;
    if(!valid(v))return;
    let value;
    try {
      if (kind==='code') value=el('key').value;
      else if(kind==='manifest') value=JSON.stringify(manifest,null,2);
      else {
        const parts=await Promise.all(['eleven-mail-reader','eleven-google'].map(async file=>{
          const res=await fetch('/js/'+file+'.js?v=20261221-creditos',{cache:'no-store',redirect:'error'});
          if(!res.ok)throw Error();
          return res.text();
        }));
        if (!parts[0].includes('function elevenRead(')||!parts[1].includes('function instalar('))throw Error();
        value=parts.join('\n\n');
      }
      if(!valid(v)||!value||el('options').hidden)return;
      await navigator.clipboard.writeText(value);
      if(valid(v)){msg('Copiado.');el('manual').hidden=true;}
    } catch {
      if(!valid(v)||el('options').hidden)return;
      if(!value){msg('Não foi possível preparar o arquivo. Tente novamente.');return;}
      const input=kind==='code'?el('key'):el('manual');
      if(kind!=='code'){input.value=value;input.hidden=false;}
      input.focus();input.select();msg('Texto selecionado. Use a opção Copiar.');
    }
  }
  el('config').addEventListener('click',()=>{
    toggle(el('options').hidden);
    if (!el('options').hidden) {el('start').open=!data?.active;request();}
  });
  el('week').addEventListener('change',report);
  el('map').addEventListener('submit',e=>{
    e.preventDefault();
    if(!data||!valid(view))return;
    const alias=el('alias').value.trim().replace(/ +/g,' ').toUpperCase(),account=el('account').value;
    if (!/^[A-Z0-9][A-Z0-9._ -]{0,63}$/.test(alias)||!data.accounts.includes(account)) {
      msg('Confira o nome que aparece após ELEVENN e selecione uma conta da planilha.');return;
    }
    if(data.routes[alias] && data.routes[alias]!==account && !confirm('Alterar a conta de todos os repasses de '+alias+'?'))return;
    request('map',{p_alias:alias,p_account:account});
  });
  el('pair').addEventListener('click',()=>request('pair'));
  el('check').addEventListener('click',()=>request());
  el('stop').addEventListener('click',()=>{
    if(confirm('Desconectar o Gmail desta pasta? Os créditos já recebidos serão mantidos.'))request('stop');
  });
  for (const [id,kind] of [['script','script'],['manifest','manifest'],['copy','code']])
    el(id).addEventListener('click',()=>copy(kind));
  document.addEventListener('fyg:screen',e=>render(e.detail?.id==='screen-dash'?{}:null));
  document.addEventListener('fyg:cloudstate',()=>render());
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){render();request();}});
  window.addEventListener('online',()=>request());
  return {render,notices};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=ElevenPayouts;
