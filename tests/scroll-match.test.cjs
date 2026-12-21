const test = require('node:test');
const assert = require('node:assert/strict');
const {describe,compare} = require('../js/scroll-match.js');

const w = 180, h = 400, top = 64, bottom = 356;

// Synthetic screen with pinned controls, sparse merchant/amount strokes and
// repeated row icons. The amount and text strokes normally vary by row.
function screen(offset, {theme = 'light', noise = 0, pattern = 0, periodic = false, sameSeller = false, empty = false} = {}) {
  const rgba = new Uint8ClampedArray(w*h*4);
  let seed = Math.round(offset*983) + pattern + 5671;
  const rand = () => ((seed = Math.imul(1664525,seed) + 1013904223 | 0) >>> 0) / 4294967296;
  function content(x,y) {
    const index = periodic ? 1 : Math.floor(y/42) + pattern*217;
    const py = y%42;
    if (py === 0) return 225;
    if (x >= 6 && x < 16 && py >= 12 && py < 25) return 72;
    const seller = sameSeller ? 1 : index;
    const line = py >= 10 && py < 17 && x >= 25 && x < 86 + (seller*13%32);
    const amount = py >= 22 && py < 28 && x >= 38 && x < 62 + (index*2%24);
    if (!line && !amount) return 249;
    const key = line ? seller : index;
    const hash = Math.imul(2654435761,(x*171 + py*101 + key*31) ^ (key*x + py));
    return hash > 0 ? 246 : line ? 36 : 112;
  }
  for (let y=0; y<h; y++) {
    for (let x=0; x<w; x++) {
      let c = 245;
      if (y < top || y >= bottom) {
        c = (y%24 < 9 && (x*9+y*11)%44<17) ? 240 : 30;
      } else if (!empty) {
        const py = y-top+offset+8400, f = py-Math.floor(py);
        c = content(x,Math.floor(py))*(1-f) + content(x,Math.ceil(py))*f;
      }
      const i = 4*(y*w+x);
      rgba[i] = rgba[i+1] = rgba[i+2] = (theme==='light'?c:255-c) + (2*rand()-1)*noise;
      rgba[i+3] = 255;
    }
  }
  return rgba;
}
const frame = (offset,opts) => describe(screen(offset,opts),w,h);

test('a assinatura não mantém pixels originais nem altera a entrada',()=>{
  const src = screen(0), before = src.slice(), signature = describe(src,w,h);
  assert.deepEqual(src,before);
  src.fill(0);
  assert.equal(compare(signature,frame(0)).kind,'same');
  for(const part of Object.values(signature)) {
    if (ArrayBuffer.isView(part)) assert.notEqual(part.buffer,src.buffer);
  }
  assert.equal(describe(src,w,h-1),null);
  assert.equal(describe(src,0,h),null);
  assert.equal(describe(src,w,99999),null);
  assert.equal(compare(null,signature).kind,'uncertain');
  assert.equal(compare(signature,describe(src.subarray(0,4*w*300),w,300)).kind,'uncertain');
});

test('rolagem para baixo e retorno ignoram os controles fixos, mesmo com compressão e fundo escuro',()=>{
  for(const theme of ['light','dark']) {
    const input = {theme,noise:9};
    const a = frame(22,input);
    for(const dy of [1,2,17,37,42,43,84,96,150,184]) {
      const b = frame(22+dy,input);
      for(const [prev,next,d] of [[a,b,dy],[b,a,-dy]]) {
        const match = compare(prev,next);
        assert.equal(match.kind,'move',JSON.stringify({theme,d,match}));
        assert.equal(match.dy,d);
        assert.ok(Math.abs(match.subpixel-d) < 0.1);
        assert.ok(match.top >= top && match.bottom <= bottom);
        assert.ok(match.bottom-match.top-Math.abs(d) >= 40);
      }
    }
  }
});

test('um deslocamento fracionário mantém a direção e a escala',()=>{
  for(const dy of [9.25,24.5,35.8,42.5,96.4]) {
    const a = frame(0), b = frame(dy,{noise:5});
    const forward = compare(a,b), reverse = compare(b,a);
    assert.equal(forward.kind,'move',JSON.stringify({dy,forward}));
    assert.equal(reverse.kind,'move');
    assert.ok(Math.abs(forward.subpixel-dy)<0.28);
    assert.ok(Math.abs(reverse.subpixel+dy)<0.28);
  }
});

test('pausas são reconhecidas, fundo liso, troca de conteúdo, saltos e repetição ambígua não geram costura',()=>{
  assert.equal(compare(frame(0),frame(0,{noise:7})).kind,'same');
  const blank = describe(new Uint8ClampedArray(4*w*h),w,h);
  assert.equal(compare(blank,blank).kind,'uncertain');
  assert.equal(compare(frame(0),frame(90,{empty:true})).kind,'uncertain');
  assert.equal(compare(frame(0),frame(24,{pattern:3})).kind,'uncertain');
  assert.equal(compare(frame(0),frame(310)).kind,'uncertain');
  const repeated = {periodic:true,noise:5};
  assert.equal(compare(frame(0,repeated),frame(33,repeated)).kind,'uncertain');
});

test('linhas parecidas requerem coincidência também fora da descrição do estabelecimento',()=>{
  const input = {sameSeller:true,noise:5}, a = frame(0,input);
  for(const dy of [0.5,17,42,84,110]) {
    const match = compare(a,frame(dy,input));
    assert.equal(match.kind,'move',JSON.stringify({dy,match}));
    assert.ok(Math.abs(match.subpixel-dy)<0.3);
  }
  // Same merchant and spacing after a jump, with unrelated amounts.
  assert.equal(compare(a,frame(310,input)).kind,'uncertain');
});
