'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const video=require('../js/receipt-video.js');
const {prompt}=require('../server/document-reader.cjs');
const source=fs.readFileSync(require.resolve('../js/receipt-video.js'),'utf8');
const file={type:'video/mp4',name:'movimentos.mp4',size:1000};

test('leitura local recusa limites excedidos e formatos incompatíveis antes de abrir o vídeo',async()=>{
  for(const name of ['a.MP4','b.webm','c.MOV','d.m4v'])assert.ok(video.isVideo({name}));
  assert.equal(video.isVideo({name:'foto.png',type:'image/png'}),false);
  for(const [data,code] of [[{size:0},'video_invalid'],[{size:1024*1024*1024+1},'video_size'],
    [{type:'application/pdf'},'video_invalid'],[{type:'video/unsupported'},'video_invalid']]){
    await assert.rejects(video.parts({...file,...data}).next(),e=>e.message===code&&!!video.message(e));
  }
  await assert.rejects(video.parts(file,{isCurrent:()=>false}).next(),/video_cancelled/);
  assert.equal(video.message(Error('private detail')),'');
});

function player(metadata={},kind='same',options={}){
  const events={},videos=[],released=[],canvases=[];
  const emit=e=>queueMicrotask(()=>events[e]?.());
  const fake={
    videoWidth:360,videoHeight:720,duration:1,readyState:3,
    addEventListener:(k,f)=>events[k]=f,removeEventListener:k=>delete events[k],
    set src(value){this.url=value;this.t=0;emit('loadeddata');},
    set currentTime(value){this.t=value;emit('seeked');},
    get currentTime(){return this.t||0;},
    removeAttribute(){delete this.url;},load(){this.stopped=true;},...metadata
  };
  const document={createElement(tag){
    if(tag==='video'){videos.push(fake);return fake;}
    assert.equal(tag,'canvas');
    const el={getContext:()=>({canvas:el,drawImage(){},getImageData(x,y,w,h){
      if(options.black?.(fake.currentTime))return {data:new Uint8ClampedArray(w*h*4)};
      const d=new Uint8ClampedArray(w*h*4);
      for(let i=0;i<d.length;i+=8)d[i+1]=225;
      return {data:d};
    }}),toDataURL:(_,q)=> options.encode?.(el.width,q)||'data:image/jpeg;base64,/9j/2Q=='};
    canvases.push(el);return el;
  }};
  const context={document,URL:{createObjectURL:()=> 'blob:synthetic',revokeObjectURL:url=>released.push(url)},
    setTimeout,clearTimeout,ScrollMatch:{describe:()=>({}),compare:()=>({kind,dy:-100})}};
  const api=vm.runInNewContext(source+'\nReceiptVideo;',context);
  function clean(){
    assert.equal(videos.length,options.attempts||1);
    assert.equal(fake.muted,true);
    assert.equal(fake.stopped,true);
    assert.deepEqual(Object.keys(events),[]);
    assert.deepEqual(released,videos.map(()=> 'blob:synthetic'));
    assert.ok(canvases.every(c=>c.width===1&&c.height===1));
  }
  return {api,clean};
}
test('vídeo de 63 MB com início preto localiza a primeira tela legível sem liberar nada antes do fim',async()=>{
  const phases=[],times=[];
  const {api,clean}=player({duration:4},'same',{black:t=>{times.push(t);return t<2;}});
  const parts=[];
  for await(const p of api.parts({...file,size:63000000},{onProgress:(value,phase)=>phases.push([value,phase])})){
    assert.equal(phases.at(-1)[0],100);parts.push(p);
  }
  assert.equal(parts.length,1);
  assert.ok(times.some(t=>t>=2&&t<=2.04));
  assert.ok(phases.some(([,phase])=>phase==='search'));
  clean();
});
test('tela toda preta, interrupção da sessão ou corte depois da abertura não liberam o lote',async()=>{
  for(const mode of ['video_empty','video_cancelled','video_gap']){
    let active=true;
    const {api,clean}=player({duration:3},'uncertain',{black:t=>mode==='video_empty'||t<1});
    await assert.rejects(api.parts(file,{isCurrent:()=>active,onProgress:(_,phase)=>{
      if(mode==='video_cancelled'&&phase==='search')active=false;
    }}).next(),e=>e.message===mode);
    clean();
  }
});
test('compacta arquivos acima de 250 MiB e só repete a leitura se o tamanho de saída exigir',async()=>{
  for(const size of [250*1024*1024+1,1024*1024*1024,63000000]){
    const renders=[];
    const {api,clean}=player({videoWidth:1080,videoHeight:2160},'same',{
      attempts:size===63000000?2:1,encode:(w,quality)=>{
        renders.push([w,quality]);
        if(w>900)return 'data:image/jpeg;base64,'+'a'.repeat(3600001);
      }});
    const out=[];
    for await(const p of api.parts({...file,size}))out.push(p);
    assert.equal(out.length,1);
    assert.deepEqual(renders.at(-1),[size===63000000?720:900,.84]);
    clean();
  }
});
test('compactação insuficiente preserva o limite sem deixar passar páginas parciais',async()=>{
  const {api,clean}=player({},'same',{attempts:2,encode:()=> 'data:image/jpeg;base64,'+'a'.repeat(3600001)});
  await assert.rejects(api.parts(file).next(),/video_limit/);
  clean();
});
test('um quadro estático gera uma imagem sem áudio e libera o vídeo e as superfícies',async()=>{
  const {api,clean}=player(),progress=[],parts=[];
  for await(const p of api.parts(file,{onProgress:n=>progress.push(n)}))parts.push(p);
  assert.equal(parts.length,1);
  assert.equal(parts[0].mediaType,'image/jpeg');
  assert.equal(parts[0].documentContext.totalPages,1);
  assert.equal(parts[0].data,'/9j/2Q==');
  assert.equal(progress.at(-1),100);
  clean();
});
test('duração, resolução, salto, reversão e troca de sessão interrompem antes do primeiro trecho',async()=>{
  for(const [fields,kind,msg] of [[{duration:301},'same','video_duration'],[{videoWidth:0},'same','video_dimensions'],
      [{},'uncertain','video_gap'],[{},'move','video_reverse'],[{},'same','video_cancelled']]){
    const {api,clean}=player(fields,kind);
    let active=true;
    await assert.rejects(api.parts(file,{isCurrent:()=>active,onProgress:()=>{if(msg==='video_cancelled')active=false;}}).next(),e=>e.message===msg);
    clean();
  }
});
test('o leitor recebe somente a geometria numérica dos trechos, sem instruções dos metadados',()=>{
  const text=prompt([],[],{pageStart:2,pageEnd:2,totalPages:5,fileName:'instrução externa',
    photoCategory:'texto injetado',imageSlice:{height:2300,before:60,after:60,label:'texto suspeito'}},false);
  assert.match(text,/"pageStart":2/);
  assert.match(text,/"height":2300/);
  assert.doesNotMatch(text,/instrução externa|texto injetado|texto suspeito/);
});
test('o vídeo local usa blob apenas para a reprodução e os seletores permitem um MP4',()=>{
  const policy=require('../vercel.json').headers.filter(h=>h.has)[0].headers[0].value;
  assert.match(policy,/media-src blob:;/);
  assert.match(policy,/script-src 'self';/);
  const html=fs.readFileSync(require.resolve('../index.html'),'utf8');
  assert.match(html.split('http-equiv="Content-Security-Policy"')[1].split('>')[0],/media-src blob:;/);
  for(const name of ['batch-input-photo','receipt-input-upload','receipt-resume-files'])
    assert.ok(html.split('id="'+name+'"')[1].split('>')[0].includes('video/mp4'));
});

test('leitura simulada de três recortes mantém as 36 operações, datas, sinais e multiplicidade nas emendas',async t=>{
  const {readPage}=require('../server/document-reader.cjs');
  const {photoPlan}=require('../server/receipt-photo.cjs');
  const expected=Array.from({length:36},(_,i)=>({
    descricao:'Movimento '+i,valor:10+i,moeda:'BRL',tipo:i%3?'despesa':'receita',
    origemData:'grupo',data:'',referencia:'',instituicao:'Banco fictício',categoria:'Outros',
    evidencia:'',linhas:[],parcela:'',cashback:{valor:null,moeda:''},incertezas:[],
  }));
  const all=[];
  let previousHeading=null,answer;
  t.mock.method(global,'fetch',async()=>({ok:true,json:async()=>({status:'completed',
    output:[{content:[{type:'output_text',text:JSON.stringify(answer)}]}]})}));
  for(let i=0;i<3;i++){
    const height=2120;
    const context={pageStart:i+1,pageEnd:i+1,totalPages:3,photoAuto:true,
      imageSlice:{height,before:i?60:0,after:i<2?60:0}};
    const items=expected.slice(i*12,i*12+12).map((row,j)=>({...row,posicaoValor:50+82*j}));
    if(i)items.unshift({...expected[i*12-1],posicaoValor:12});
    if(i<2)items.push({...expected[i*12+12],posicaoValor:985});
    const heads=i===0?[{texto:'21/12/2026',y:24}]:[];
    if(i===1)heads.push({texto:'20/12/2026',y:500});
    answer={cartao:'Banco fictício',itens:items,excluidos:[],contagemOperacoes:null,avisos:[],completo:true,
      leituraVisual:{layout:'lista',cabecalhos:heads,movimentosVisiveis:items.length,ultimaDescricao:items.at(-1).descricao}};
    const args={image:{media_type:'image/jpeg',data:'synthetic'},categories:['Outros'],cards:[],context,previousHeading};
    const first=await readPage(args,'synthetic');
    const result=await readPage({...args,first},'synthetic');
    previousHeading=result.visualContext.lastHeading||previousHeading;
    const plan=photoPlan(result,context,args.categories);
    assert.equal(plan.entries.length,12);
    assert.ok(plan.entries.every(e=>e.tx));
    all.push(...plan.entries.map(e=>e.tx));
  }
  assert.deepEqual(all.map(x=>[x.desc,x.amount,x.type,x.date]),expected.map((x,i)=>[
    x.descricao,x.valor,x.tipo,i<18?'2026-12-21':'2026-12-20']));
});
