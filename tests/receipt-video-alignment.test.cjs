const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const script=fs.readFileSync(require.resolve('../js/receipt-video.js'),'utf8');
const {align}=vm.runInNewContext(script.replace('return {isVideo,parts,message};','return {align};')+'\nReceiptVideo;');
const ctx={canvas:{},drawImage(frame){this.data=frame.data;},getImageData(){return {data:this.data};}};
const h=720,w=144;
function frame(offset,touch=false,repeat=false){
  const data=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++){
    // Fixed header, repeated style of entries, different amounts.
    const row=y<215?y:y+offset, line=Math.floor(row/44);
    for(let x=10;x<134;x++){
      const token=repeat?1:line;
      const glyph=(x*23+token*17+Math.floor(x/8)*token*3)%31;
      const word=(Math.floor(x/8)*13+token*5)%17;
      if(row%44<15 && glyph<15 && word<11 && (x<74||x>95))data[(y*w+x)*4+1]=140+row%7*18;
      if(touch&&(x-83)**2+(y-450)**2<25)data[(y*w+x)*4+1]=160;
    }
  }
  return {height:h,data};
}
test('cabeçalho fixo e toque não escondem deslocamento ou retorno curto',()=>{
  const start=frame(0);
  assert.equal(align(ctx,start,frame(0,true),2)?.kind,'same');
  for(const delta of [85,-35]){
    const result=align(ctx,start,frame(delta,true),2);
    assert.equal(result?.kind,'move');
    assert.equal(result.dy,delta/2);
  }
});
test('linha nova no rodapé não é uma pausa e correspondências ambíguas não são aceitas',()=>{
  const start=frame(0),end=frame(0);
  for(let y=682;y<689;y++)for(let x=14;x<126;x+=3)end.data[(y*w+x)*4+1]=225;
  assert.equal(align(ctx,start,end,2),null);
  assert.equal(align(ctx,frame(0,false,true),frame(59,false,true),2),null);
  assert.equal(align(ctx,start,frame(525),2),null);
  const blank={height:h,data:new Uint8ClampedArray(w*h*4)};
  assert.equal(align(ctx,blank,blank,2),null);
});
