const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = ['eleven-mail-reader','eleven-google'].map(name =>
  readFileSync(join(__dirname, '../js', name + '.js'), 'utf8')).join('\n');
const project = readFileSync(join(__dirname, '../js/cloud.js'),'utf8').match(/const DEFAULT_URL = "(https:\/\/[a-z0-9]+\.supabase\.co)"/)[1];
const sha = s => createHash('sha256').update(s).digest('hex');
const code = sha('fictitious pairing code');
const start = Date.parse('2026-05-09T01:15:00Z');
const label = 'Label_17';
const subject = 'Acme Test received $1,207.65 from ELEVENN SAMPLE';

function properties(values = {}) {
  return {
    getProperty:k=>values[k] ?? null, getProperties:()=>({...values}),
    setProperty:(k,v)=>{values[k]=v;}, setProperties:o=>Object.assign(values,o),
    deleteProperty:k=>{delete values[k];}
  };
}
function trigger(name) { return {getHandlerFunction:()=>name}; }
function setup() {
  const settings = properties({BENEFICIARIO:'Acme Test',CODIGO:code});
  const user = properties({unrelated:'keep'});
  const calls = [], logs = [], triggers = [trigger('unrelated')], reads = [];
  const ledgers = new Map(), messages = new Map();
  const h = {settings,user,calls,logs,triggers,reads,ledgers,messages,label,now:start,active:null};
  let uuid = 0;
  h.add = (id, opts = {}) => {
    const headers = {'Message-ID':'<' + (opts.ref || id) + '@example.test>',
      'From':'Mercury <hello@mercury.com>', 'Subject':subject,
      'Authentication-Results':'mx.google.com; dkim=pass header.i=@mercury.com; dmarc=pass header.from=mercury.com',
      ...opts.headers};
    messages.set(id,{internalDate:String(opts.time ?? h.now+1),labelIds:opts.labels || [label],
      payload:{headers:Object.entries(headers).map(([name,value])=>({name,value}))}});
  };
  h.add('old',{time:start-1});
  const Gmail = {Users:{
    Labels:{list(me){assert.equal(me,'me');return {labels:[{name:'Eleven-Repasses',id:h.label,type:'user'}]};}},
    Messages:{
      list(me,opts) {
        assert.equal(me,'me');
        assert.deepEqual([...opts.labelIds],[label]);
        assert.equal(opts.includeSpamTrash,false);
        assert.equal(opts.fields,'messages(id),nextPageToken');
        assert.equal('q' in opts,false);
        const offset = Number(opts.pageToken || 0), end = offset + 12;
        return {messages:[...messages.keys()].slice(offset,end).map(id=>({id})),
          nextPageToken:messages.size>end ? String(end) : undefined};
      },
      get(me,id,opts) {
        assert.equal(me,'me');
        assert.equal(opts.format,'metadata');
        assert.equal(opts.fields,'internalDate,labelIds,payload(headers(name,value))');
        for (const header of ['From','Subject','Message-ID','Authentication-Results','X-Forwarded-To','In-Reply-To']) {
          assert.ok(opts.metadataHeaders.includes(header));
        }
        reads.push(id);
        if (h.unavailable === id) throw Error('Gmail unavailable');
        return messages.get(id);
      }
    }
  }};
  const ScriptApp = {
    getProjectTriggers:()=>triggers.slice(), deleteTrigger:t=>triggers.splice(triggers.indexOf(t),1),
    newTrigger(name) {
      assert.equal(name,'sincronizarRepasses');
      return {timeBased:()=>({everyHours(n){
        assert.equal(n,1);
        return {create:()=>triggers.push(trigger(name))};
      }})};
    }
  };
  const UrlFetchApp = {fetch(url,opts) {
    assert.equal(url,project + '/rest/v1/rpc/eleven_email_receive');
    assert.equal(opts.method,'post');
    assert.equal(opts.followRedirects,false);
    assert.equal(opts.validateHttpsCertificates,true);
    assert.match(opts.headers.apikey,/^sb_publishable_/);
    const body = JSON.parse(opts.payload);
    assert.deepEqual(Object.keys(body).sort(),['p_items','p_key','p_next']);
    calls.push(body);
    const {p_items:items,p_key:key,p_next:next} = body;
    assert.ok(items.length<=50);
    let status = 'invalid';
    if (next && !h.active && key === code && !items.length) {
      h.active = next;
      status = 'ok';
    } else if (next === null && h.active === sha(key) && !items.some(x=>x.ref===h.conflict)) {
      for (const row of items) {
        assert.deepEqual(Object.keys(row).sort(),['alias','cents','paid','ref']);
        if (ledgers.has(row.ref)) assert.deepEqual(row,ledgers.get(row.ref));
        ledgers.set(row.ref,row);
      }
      status = 'ok';
    }
    if (h.lost === calls.length) return {getResponseCode:()=>503};
    return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(status)};
  }};
  h.app = vm.createContext({
    Gmail, ScriptApp, UrlFetchApp, console:{log:line=>logs.push(line)},
    Date:class extends Date {static now(){return h.now;}},
    PropertiesService:{getScriptProperties:()=>settings,getUserProperties:()=>user},
    Utilities:{
      getUuid:()=> 'fake uuid ' + (++uuid), DigestAlgorithm:{SHA_256:'sha256'}, Charset:{UTF_8:'utf8'},
      computeDigest:(algorithm,s,encoding)=>[...new Int8Array(createHash(algorithm).update(s,encoding).digest())],
      formatDate:(d,timeZone)=>new Intl.DateTimeFormat('sv-SE',{timeZone}).format(d)
    },
    LockService:{getUserLock:()=>({
      tryLock(){if(h.locked)return false;h.locked=true;return true;},
      releaseLock(){h.locked=false;}
    })}
  });
  vm.runInContext(source,h.app);
  return h;
}

test('Eleven testa até 20 avisos no marcador sem enviar, gravar ou exibir conteúdo',()=>{
  const h=setup();
  for (let i=0;i<24;i++) h.add('m'+i);
  h.app.testarLeitura();
  assert.equal(h.reads.length,20);
  assert.equal(h.calls.length,0);
  assert.deepEqual(h.user.getProperties(),{unrelated:'keep'});
  assert.equal(h.triggers.length,1);
  assert.match(h.logs.join(' '),/20 de 20/);
  assert.doesNotMatch(h.logs.join(' '),/Acme|SAMPLE|1,207|example\.test|[a-f0-9]{64}/);
  h.settings.setProperty('BENEFICIARIO','Outra empresa');
  assert.throws(()=>h.app.instalar(),/Nenhum aviso/);
  assert.equal(h.calls.length,0);
  assert.equal(h.locked,false);
});

test('Eleven instala tarefa horária, ignora antigos e revalida o marcador antes do envio',()=>{
  const h=setup();
  h.app.instalar();
  const s=JSON.parse(h.user.getProperty('ygSession'));
  assert.equal(h.settings.getProperty('CODIGO'),null);
  assert.equal(h.user.getProperty('ygPending'),null);
  assert.equal(h.triggers.length,2);
  assert.deepEqual(h.calls,[{p_key:code,p_next:sha(s.key),p_items:[]}]);
  assert.equal(s.since,start);
  h.add('moved',{labels:['INBOX']});
  h.add('late-old',{time:start-2});
  h.add('new');
  h.app.sincronizarRepasses();
  assert.deepEqual(h.calls.at(-1).p_items,[{alias:'SAMPLE',cents:120765,paid:'2026-05-08',ref:sha('<new@example.test>')}]);
  assert.equal(h.ledgers.size,1);
  h.app.sincronizarRepasses();
  assert.deepEqual(h.calls.at(-1).p_items,[]);
  assert.equal(h.reads.filter(x=>x==='new').length,1);
  assert.doesNotMatch(h.logs.join(' '),/Acme|SAMPLE|1,207|example\.test|[a-f0-9]{64}/);
});

test('Eleven recupera a mesma chave e a data de corte se a resposta do pareamento se perder',()=>{
  const h=setup();
  h.lost=1;
  assert.throws(()=>h.app.instalar(),/Falha de conexão/);
  assert.equal(h.triggers.length,1);
  assert.equal(h.user.getProperty('ygSession'),null);
  h.add('during-retry');
  h.now+=60000;
  h.app.instalar();
  assert.equal(h.calls[0].p_next,h.calls[1].p_next);
  assert.equal(JSON.parse(h.user.getProperty('ygSession')).since,start);
  h.app.sincronizarRepasses();
  assert.equal(h.ledgers.size,1);
});

test('Eleven reenvia lote interrompido com as mesmas referências sem perder ou duplicar créditos',()=>{
  const h=setup();
  h.app.instalar();
  for(let i=0;i<55;i++) h.add('id'+i);
  h.lost=3;
  assert.throws(()=>h.app.sincronizarRepasses(),/Falha de conexão/);
  assert.equal(h.user.getProperty('ygIds0'),null);
  h.app.sincronizarRepasses();
  assert.deepEqual(h.calls.map(x=>x.p_items.length),[0,50,5,50,5]);
  assert.deepEqual(h.calls.slice(1,3),h.calls.slice(3));
  h.add('copy',{ref:'id0'});
  h.app.sincronizarRepasses();
  assert.equal(h.ledgers.size,55);
});

test('Eleven processa só avisos autênticos e repete falhas de leitura sem marcar como concluídas',()=>{
  const h=setup();
  h.app.instalar();
  h.add('ok');
  h.add('fraud',{headers:{'Authentication-Results':'mx.google.com; dkim=fail; dmarc=fail'}});
  h.unavailable='fraud';
  assert.throws(()=>h.app.sincronizarRepasses(),/Gmail unavailable/);
  assert.equal(h.calls.length,1);
  assert.equal(h.locked,false);
  h.unavailable=null;
  assert.throws(()=>h.app.sincronizarRepasses(),/ignorados: 1/);
  assert.deepEqual([...h.ledgers.keys()],[sha('<ok@example.test>')]);
  h.app.sincronizarRepasses();
  assert.equal(h.calls.at(-1).p_items.length,0);
});

test('uma referência em conflito não impede as demais e o retry é isolado',()=>{
  const h=setup();
  h.app.instalar();
  h.add('before');h.add('conflict');h.add('after');
  h.conflict=sha('<conflict@example.test>');
  assert.throws(()=>h.app.sincronizarRepasses(),/Créditos recusados: 1/);
  assert.equal(h.ledgers.size,2);
  h.conflict=null;
  h.app.sincronizarRepasses();
  assert.equal(h.ledgers.size,3);
  assert.equal(h.calls.at(-1).p_items.length,1);
  assert.equal(h.calls.at(-1).p_items[0].ref,sha('<conflict@example.test>'));
});

test('Eleven bloqueia concorrência, troca de configuração e recusa do servidor, e desinstala só o próprio vínculo',()=>{
  const h=setup();
  h.settings.setProperty('CODIGO',sha('invalid'));
  assert.throws(()=>h.app.instalar(),/inválido/);
  assert.equal(h.triggers.length,1);
  h.settings.setProperty('CODIGO',code);
  h.app.instalar();
  h.locked=true;
  assert.throws(()=>h.app.sincronizarRepasses(),/andamento/);
  h.locked=false;
  h.label='different';
  assert.throws(()=>h.app.sincronizarRepasses(),/mudou/);
  h.label=label;
  h.settings.setProperty('BENEFICIARIO','Outro nome');
  assert.throws(()=>h.app.sincronizarRepasses(),/mudou/);
  h.settings.setProperty('BENEFICIARIO','Acme Test');
  h.add('not-authorized');
  h.active=null;
  assert.throws(()=>h.app.sincronizarRepasses(),/recusou/);
  assert.equal(h.ledgers.size,0);
  assert.equal(h.user.getProperty('ygIds0'),null);
  h.user.setProperties({ygPending:'abc',ygIds0:'a',ygIds250:'b'});
  h.app.desinstalar();
  assert.deepEqual(h.user.getProperties(),{unrelated:'keep'});
  assert.deepEqual(h.triggers.map(t=>t.getHandlerFunction()),['unrelated']);
  assert.throws(()=>h.app.sincronizarRepasses(),/Instale/);
});
