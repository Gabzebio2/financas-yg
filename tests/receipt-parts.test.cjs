const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const PDFLib = require('../lib/pdf-lib.min.js');
const source = fs.readFileSync(path.resolve(__dirname, '../js/receipt.js'), 'utf8');

function environment(extra = {}) {
  const ctx = vm.createContext({ document: { addEventListener() {} }, PDFLib, Array, ...extra });
  vm.runInContext(source + '\nthis.receipt = Receipt;', ctx);
  return ctx.receipt;
}
async function collect(stream) { const parts = []; for await (const part of stream) parts.push(part); return parts; }

test('PDF real de cinco páginas é repartido em 2+2+1 sem omitir nem reordenar páginas', async () => {
  const pdf = await PDFLib.PDFDocument.create();
  for (let i = 0; i < 5; i++) pdf.addPage([200 + i, 300 + i]);
  const bytes = await pdf.save();
  const parts = await collect(environment().prepareParts({ type: 'application/pdf', name: 'sintetico.pdf', size: bytes.length, arrayBuffer: async () => bytes }));
  assert.deepEqual(parts.map((p) => ({ ...p.documentContext })), [
    { pageStart: 1, pageEnd: 2, totalPages: 5 }, { pageStart: 3, pageEnd: 4, totalPages: 5 }, { pageStart: 5, pageEnd: 5, totalPages: 5 }
  ]);
  const widths = [];
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part.data, 'base64') <= 3 * 1024 * 1024);
    const recovered = await PDFLib.PDFDocument.load(part.data);
    widths.push(...recovered.getPages().map((page) => page.getWidth()));
  }
  assert.deepEqual(widths, [200,201,202,203,204]);
});
test('repreparar um PDF mantém o hash de cada página e permite retomar após reabrir',async()=>{
 const pdf=await PDFLib.PDFDocument.create();pdf.addPage([100,200]);pdf.addPage([150,300]);
 const data=await pdf.save(),file={type:'application/pdf',name:'ficticio.pdf',size:data.length,arrayBuffer:async()=>data};
 const first=await collect(environment().prepareParts(file,{singlePage:true}));
 const second=await collect(environment().prepareParts(file,{singlePage:true}));
 assert.deepEqual(first.map(p=>p.data),second.map(p=>p.data));
 for(const p of first)assert.equal((await PDFLib.PDFDocument.load(p.data,{updateMetadata:false})).getCreationDate(),undefined);
});

test('chunk PDF acima de 3 MiB recua para uma página sem pular a seguinte', async () => {
  const copies = [];
  const fake = { PDFDocument: {
    load: async () => ({ getPageCount: () => 3 }),
    create: async () => {
      let count;
      return { copyPages: async (_, indices) => { copies.push(Array.from(indices)); count = indices.length; return indices; }, addPage() {},
        saveAsBase64: async () => count === 2 ? 'A'.repeat(3 * 1024 * 1024 / 3 * 4 + 4) : 'YWJjZA==' };
    }
  } };
  const parts = await collect(environment({ PDFLib: fake }).prepareParts({ name: 'denso.pdf', size: 10, arrayBuffer: async () => new ArrayBuffer(0) }));
  assert.deepEqual(parts.map((p) => p.documentContext.pageStart), [1,2,3]);
  assert.deepEqual(copies, [[0,1],[0],[1,2],[1],[2]]);
});

test('limites, PDF inválido e página indivisível são falhas explícitas', async () => {
  const receipt = environment();
  await assert.rejects(collect(receipt.prepareParts({ name: 'large.pdf', size: 51 * 1024 * 1024 })), /pdf_entrada_grande/);
  await assert.rejects(collect(receipt.prepareParts({ name: 'invalid.pdf', size: 3, arrayBuffer: async () => Buffer.from('bad') })), /pdf_protegido/);
  const fake = { PDFDocument: { load: async () => ({ getPageCount: () => 1 }), create: async () => ({ copyPages: async () => [0], addPage() {}, saveAsBase64: async () => 'A'.repeat(5 * 1024 * 1024) }) } };
  await assert.rejects(collect(environment({ PDFLib: fake }).prepareParts({ name: 'scan.pdf', size: 10, arrayBuffer: async () => new ArrayBuffer(0) })), /pdf_pagina_grande:1/);
});

test('captura alta preserva largura e cobre a imagem inteira com sobreposição de 120 pixels', async () => {
  const canvases = [], draws = [];
  class FileReader { readAsDataURL() { this.result = 'data:image/png;base64,YQ=='; this.onload(); } }
  class Image { constructor() { this.width = 1080; this.height = 12000; } set src(_) { this.onload(); } }
  const receipt = environment({ FileReader, Image, document: { addEventListener() {}, createElement() {
    const canvas = { width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage(...args) { draws.push(args); } }), toDataURL: () => 'data:image/jpeg;base64,YQ==' };
    canvases.push(canvas); return canvas;
  } } });
  const parts = await collect(receipt.prepareParts({ name: 'tall.png', size: 1000 }));
  assert.equal(parts.length, 6);
  assert.equal(canvases.filter(c=>c.width===1080 && c.height<=2200).length,parts.length);
  assert.equal(draws[0][2], 0);
  for (let i = 1; i < draws.length; i++) assert.equal(draws[i - 1][2] + draws[i - 1][4] - draws[i][2], 120);
  assert.equal(draws.at(-1)[2] + draws.at(-1)[4], 12000);
  assert.deepEqual(parts.map((p) => p.documentContext.pageStart), [1,2,3,4,5,6]);
  assert.equal(parts.reduce((n,p)=>n+p.documentContext.imageSlice.height-p.documentContext.imageSlice.before-p.documentContext.imageSlice.after,0),12000);
});

test('tela de 1080 por 2340 mantém juntos o cabeçalho e a última operação', async()=>{
  class FileReader {readAsDataURL(){this.result='data:image/png;base64,YQ==';this.onload();}}
  class Image {constructor(){this.width=1080;this.height=2340;}set src(_){this.onload();}}
  const draws=[];
  const receipt=environment({Image,FileReader,document:{addEventListener(){},createElement(){return {
    getContext:()=>({fillRect(){},drawImage(...args){draws.push(args);}}),toDataURL:()=> 'data:image/jpeg;base64,YQ=='
  };}}});
  const parts=await collect(receipt.prepareParts({name:'phone.png',size:100}));
  assert.equal(parts.length,1);assert.equal(draws[0][2],0);assert.equal(draws[0][4],2340);
});

test('imagem muito grande em pixels falha antes de criar canvases', async () => {
  let canvases = 0;
  class FileReader { readAsDataURL() { this.result = 'data:image/png;base64,YQ=='; this.onload(); } }
  class Image { constructor() { this.width = 1080; this.height = 100000; } set src(_) { this.onload(); } }
  const receipt = environment({ FileReader, Image, document: { addEventListener() {}, createElement() { canvases++; throw new Error('should not render'); } } });
  await assert.rejects(collect(receipt.prepareParts({ name: 'large.png', size: 1000 })), /imagem_pixels/);
  assert.equal(canvases, 0);
});

test('vídeo só libera os JPEGs após a preparação completa e preserva o contexto das emendas', async () => {
  const file={name:'sintetico.mp4',type:'video/mp4',size:20};
  const page=n=>({mediaType:'image/jpeg',data:'/9j/2Q==',label:'trecho '+n,
    documentContext:{pageStart:n,pageEnd:n,totalPages:2,imageSlice:{height:1800,before:n===1?0:60,after:n===1?60:0}}});
  const use=parts=>environment({ReceiptVideo:{isVideo:f=>f===file,parts,message:e=>e.message==='video_gap'?'Salto de rolagem.':''}});
  let done=false;
  const api=use(async function*(f,{onProgress,isCurrent}){
    assert.equal(f,file);assert(isCurrent());
    onProgress(12);yield page(1);onProgress(97);yield page(2);done=true;
  });
  const seen=[],progress=[];
  for await(const part of api.prepareParts(file,{onProgress:n=>progress.push(n)})){assert(done);seen.push(part);}
  assert.deepEqual(seen,[page(1),page(2)]);
  assert.deepEqual(progress,[12,97]);
  assert.equal(api.prepFailMsg(Error('video_gap')),'Salto de rolagem.');
  for(const mutate of [p=>p.length=0,p=>p.pop(),p=>p.reverse(),p=>p[1].documentContext.totalPages=3,
    p=>p[1].documentContext.imageSlice.before=59,p=>p[0].mediaType='video/mp4',p=>p[0].data='AAAA']){
    const pages=[page(1),page(2)];mutate(pages);
    const bad=use(async function*(){yield* pages;});
    await assert.rejects(bad.prepareParts(file).next(),/video_incomplete/);
  }
  const failed=use(async function*(){yield page(1);throw Error('video_gap');});
  await assert.rejects(failed.prepareParts(file).next(),/video_gap/);
  const cancelled=use(async function*(){yield page(1);yield page(2);});
  await assert.rejects(cancelled.prepareParts(file,{isCurrent:()=>false}).next(),/context_changed/);
  await assert.rejects(environment().prepareParts(file).next(),/video_unavailable/);
});
