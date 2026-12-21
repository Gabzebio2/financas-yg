"use strict";

// Build one continuous document from a local screen recording. Never upload
// the video, its audio, file metadata or individual sampled frames.
const ReceiptVideo = (() => {
  const WIDTH=180, COMPACT_FILE=250*1024*1024, MAX_FILE=1024*1024*1024, MAX_SECONDS=300;
  const MAX_PAGES=120, MAX_BYTES=100000000, PAD=60, CAP=3000;
  const messages={
    video_size:"O vídeo ultrapassa 1 GB. Divida a gravação para preparar o extrato no aparelho.",
    video_duration:"Envie até 5 minutos de gravação por vez.",
    video_invalid:"Não foi possível abrir o vídeo. Use uma gravação de tela em MP4 (H.264) ou WebM compatível com este navegador.",
    video_dimensions:"Resolução incompatível. Use uma gravação de tela legível, de até 4K, sem girar o aparelho.",
    video_gap:"A rolagem pulou uma parte do extrato. Grave de novo mais devagar, sem cortes, com as linhas sempre visíveis.",
    video_reverse:"O vídeo volta para cima. Grave do início ao fim, rolando o extrato em um só sentido.",
    video_empty:"Não encontrei linhas legíveis nos quadros examinados. Reproduza a gravação na galeria. Se o extrato estiver oculto, envie o PDF do banco.",
    video_limit:"O extrato ficou longo demais para um envio. Divida a gravação em dois vídeos entre operações.",
    video_device:"Não foi possível preparar o vídeo neste aparelho. Tente uma gravação menor em MP4 ou envie o PDF.",
    video_cancelled:"Preparo cancelado. Nenhum trecho deste vídeo foi enviado."
  };
  function message(error){return Object.hasOwn(messages,error?.message)?messages[error.message]:"";}
  const isVideo=file=>!!file&&(/^video\//i.test(file.type||"")||/\.(?:mp4|webm|mov|m4v)$/i.test(file.name||""));
  function checkFile(file){
    if(!isVideo(file)||!Number.isSafeInteger(file.size)||file.size<=0)throw Error("video_invalid");
    if(file.size>MAX_FILE)throw Error("video_size");
    const mime=(file.type||"").toLowerCase().split(";")[0];
    if(!["video/mp4","video/webm","video/quicktime","video/x-m4v","video/mov"].includes(mime)&&
       !((!mime||mime==="application/octet-stream")&&/\.(?:mp4|webm|mov|m4v)$/i.test(file.name||"")))throw Error("video_invalid");
  }
  function waitFor(video,event,action){
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{
        clearTimeout(timer);
        video.removeEventListener(event,ready);
        video.removeEventListener("error",failed);
      };
      function ready(){cleanup();resolve();}
      function failed(){cleanup();reject(Error("video_invalid"));}
      const timer=setTimeout(failed,15000);
      video.addEventListener(event,ready);
      video.addEventListener("error",failed);
      try{action();}catch{failed();}
    });
  }
  function canvas(w,h,pool){
    const el=document.createElement("canvas");
    pool.push(el);
    el.width=w;el.height=h;
    const ctx=el.getContext("2d",{alpha:false,willReadFrequently:true});
    if(!ctx)throw Error("video_device");
    return ctx;
  }
  // Each descriptor is small. Full resolution stays in at most two video
  // canvases and a bounded sliding buffer, even for a five-minute capture.
  function thumb(ctx,src){
    const {width:w,height:h}=ctx.canvas;
    ctx.drawImage(src,0,0,w,h);
    const data=ctx.getImageData(0,0,w,h).data;
    return ScrollMatch.describe(data,w,h);
  }
  function hasInk(ctx){
    const {width:w,height:h}=ctx.canvas;
    const pixels=ctx.getImageData(0,0,w,h).data;
    let marks=0,rows=0;
    for(let y=Math.floor(h*.09);y<h*.93;y++){
      let edges=0;
      for(let x=5;x<w-5;x++){
        const i=(y*w+x)*4;
        // A low-contrast dark theme or coloured digits need not change green.
        if(Math.abs(pixels[i+1]-pixels[i-3])>13 || Math.abs(pixels[i]-pixels[i-4])>16 ||
           Math.abs(pixels[i+2]-pixels[i-2])>16)edges++;
      }
      // A spinner, scroll thumb or horizontal rule alone is not a statement.
      if(edges>=6){marks+=edges;rows++;}
      if(marks>40&&rows>=3)return true;
    }
    return false;
  }
  // Place each cut in a gap between rows. Prefer the centre of a band of
  // blank pixels near the middle over an arbitrary boundary through an amount.
  function quietCut(probe,source,lo,hi){
    lo=Math.ceil(lo);hi=Math.floor(hi);
    if(hi<lo)throw Error("video_gap");
    const h=hi-lo+1,w=probe.canvas.width,mid=(lo+hi)/2;
    probe.canvas.height=h;
    probe.drawImage(source,0,lo,source.width,h,0,0,w,h);
    const px=probe.getImageData(0,0,w,h).data;
    let run=0,bestScore=-1e9,best=Math.round(mid);
    for(let y=0;y<h;y++){
      let edges=0;
      for(let x=3;x<w-3;x++){
        const p=(y*w+x)*4;
        if(Math.abs(px[p+1]-px[p-3])>14||Math.abs(px[p]-px[p-4])>18||Math.abs(px[p+2]-px[p-2])>18)edges++;
      }
      run=edges<2?run+1:0;
      const at=y+lo-Math.floor(run/2);
      const score=Math.min(run,52)-Math.abs(at-mid)*.09-edges*3;
      if(score>bestScore){bestScore=score;best=at;}
    }
    return best;
  }
  function composer(w,pool,compact){
    const buffer=canvas(w,CAP,pool),out=canvas(w,1,pool),probe=canvas(WIDTH,1,pool);
    const pages=[];
    let used=0,bytes=0;
    function save(end){
      if(pages.length>=MAX_PAGES)throw Error("video_output_limit");
      out.canvas.height=end;
      out.drawImage(buffer.canvas,0,0,w,end,0,0,w,end);
      let data="";
      for(const quality of compact?[.84,.78,.74]:[.91,.82,.74]){
        const url=out.canvas.toDataURL("image/jpeg",quality);
        if(!url.startsWith("data:image/jpeg;base64,"))throw Error("video_device");
        data=url.slice(23);
        if(data.length<=3600000)break;
      }
      if(!data||data.length>3600000)throw Error("video_output_limit");
      bytes+=data.length*3/4;
      if(bytes>MAX_BYTES)throw Error("video_output_limit");
      pages.push({data,height:end});
    }
    function append(source,start,end){
      if(start<0||end>source.height||end<=start)throw Error("video_gap");
      while(start<end){
        if(used===CAP){
          const cut=quietCut(probe,buffer.canvas,1960,2340);
          save(cut+PAD);
          const carry=used-cut+PAD;
          buffer.drawImage(buffer.canvas,0,cut-PAD,w,carry,0,0,w,carry);
          used=carry;
        }
        const rows=Math.min(end-start,CAP-used);
        buffer.drawImage(source,0,start,w,rows,0,used,w,rows);
        start+=rows;used+=rows;
      }
    }
    function finish(){
      save(used);
      const totalPages=pages.length;
      return pages.map(({data,height},i)=>({
        mediaType:"image/jpeg",data,label:"trecho "+(i+1)+" de "+totalPages,
        documentContext:{pageStart:i+1,pageEnd:i+1,totalPages,
          ...(totalPages>1?{imageSlice:{height,before:i?PAD:0,after:i+1<totalPages?PAD:0}}:{})}
      }));
    }
    return {append,finish};
  }

  // Refine the displacement against actual screen rows. Restrict the search to
  // a few pixels around the independently established coarse registration.
  function join(left,right,match,scale,start,probe,lines){
    const h=left.height,w=left.width;
    const shift=Math.round((match.subpixel??match.dy)*scale);
    const margin=Math.ceil(scale*2)+3;
    const top=Math.max(0,Math.ceil(match.top*scale))+margin;
    const bottom=Math.min(h,Math.floor(match.bottom*scale))-shift-margin;
    if(!Number.isFinite(shift)||shift<=0||bottom-top<Math.max(24,h*.07))throw Error("video_gap");
    const mid=(top+bottom)/2, radius=Math.min((bottom-top)*.36,Math.max(45,h*.11));
    const cut=quietCut(probe,right,Math.max(mid-radius,start-shift+margin),mid+radius);
    const y0=Math.max(top,cut-165),y1=Math.min(bottom,cut+165);
    const band=y1-y0;
    if(band<12)throw Error("video_gap");
    const col=lines.canvas.width;
    function pixels(src,from,count){
      lines.canvas.height=count;
      lines.drawImage(src,0,from,w,count,0,0,col,count);
      return lines.getImageData(0,0,col,count).data;
    }
    const old=pixels(left,y0+shift-margin,band+margin*2),fresh=pixels(right,y0,band);
    let best=Infinity,dy=shift;
    for(let d=-margin;d<=margin;d++){
      const offset=(margin+d)*col*4;
      let err=0;
      for(let i=0;i<fresh.length;i+=4)err+=Math.abs(old[i+offset+1]-fresh[i+1]);
      const score=err/(band*col)+Math.abs(d)*.025;
      if(score<best){best=score;dy=shift+d;}
    }
    if(best>12||dy<=0||cut+dy<=start||cut+dy>h)throw Error("video_gap");
    return {end:cut+dy,start:cut};
  }

  // For uncertain thumbnails, preserve every vertical pixel while reducing
  // the width. A small touch dot has little weight next to several lines of
  // text. Do not erase, fill or synthesize any part of the actual statement.
  function profile(ctx,source){
    const h=source.height,w=144,bins=32;
    ctx.canvas.width=w;
    ctx.canvas.height=h;
    ctx.drawImage(source,0,0,w,h);
    const pixels=ctx.getImageData(0,0,w,h).data,rows=new Uint8Array(h*bins),energy=new Float64Array(h);
    for(let y=0;y<h;y++){
      const pos=y*bins;
      for(let x=8;x<w-8;x++){
        const i=(y*w+x)*4;
        const edge=Math.max(0,Math.abs(pixels[i+1]-pixels[i-3])-13);
        const k=pos+Math.floor((x-8)/4);
        if(edge>rows[k])rows[k]=edge;
      }
      for(let k=pos;k<pos+bins;k++)energy[y]+=rows[k]*rows[k];
    }
    return {rows,energy};
  }
  function align(ctx,left,right,scale){
    const h=left.height,bins=32,a=profile(ctx,left),b=profile(ctx,right);
    const border=Math.round(h*.09);
    let lo=h,hi=0,difference=0,texture=0,ink=0;
    for(let y=border;y<h-Math.round(h*.055);y++){
      let diff=0;
      for(let k=y*bins;k<(y+1)*bins;k++)diff+=(a.rows[k]-b.rows[k])**2;
      difference+=diff;texture+=a.energy[y]+b.energy[y];
      if(a.energy[y]+b.energy[y]>1800)ink++;
      if(diff>12000){lo=Math.min(lo,y);hi=y+1;}
    }
    // A solid field or repeating texture offers no independent landmarks.
    if(ink<h*.03||ink>h*.78)return null;
    function pause(){
      // A narrow touch marker can move while the statement is stationary.
      // Even a single new text line near the edge must trigger refinement.
      let changed=0;
      for(let y=Math.floor(.03*h);y<h*.97;y++){
        let width=0;
        for(let i=y*bins;i<(y+1)*bins;i++)if(Math.abs(a.rows[i]-b.rows[i])>35)width++;
        if(width>=6&&++changed>=Math.max(3,h*.004))return null;
      }
      return {kind:'same',dy:0};
    }
    const alike=1-difference/texture;
    if(alike>.98&&texture>1000000)return pause();
    if(hi-lo<h*.22)return null;
    const top=Math.max(border,lo-6),bottom=Math.min(h-Math.round(h*.055),hi+6);
    const limit=Math.min(Math.round(h*.55),Math.round(bottom-top-h*.25));
    // Keep at least a quarter-screen in common. A candidate must explain
    // both sides, including row edges that have no counterpart in the other.
    const fits=[];
    for(let d=-limit;d<=limit;d++){
      const from=top+Math.max(0,-d),to=bottom-Math.max(0,d);
      let total=0,dot=0,count=0,first=h,last=0;
      for(let y=from;y<to;y+=4){
        const i=y+d,p=a.energy[i]+b.energy[y];
        if(p<1800)continue;
        total+=p;
        if(!a.energy[i]||!b.energy[y])continue;
        let prod=0;
        for(let j=y*bins;j<(y+1)*bins;j++)prod+=a.rows[j+d*bins]*b.rows[j];
        dot+=prod;
        if(prod>.39*p){count++;last=y;if(first===h)first=y;}
      }
      const score=2*dot/total;
      if(total>800000&&count>14&&last-first>h*.12&&score>.6)fits.push({d,score});
    }
    fits.sort((x,y)=>y.score-x.score);
    const best=fits[0],second=best&&fits.find(x=>Math.abs(x.d-best.d)>4);
    // Reject competing offsets from repeated merchants or similar amounts.
    if(!best||best.score<.964||second&&second.score>best.score-.015)return null;
    if(!best.d)return pause();
    return {kind:'move',dy:best.d/scale,subpixel:best.d/scale,top:top/scale,bottom:bottom/scale};
  }

  async function prepare(file,options,maxWidth){
    checkFile(file);
    const check=()=>{if(options.isCurrent&&!options.isCurrent())throw Error("video_cancelled");};
    check();
    if(typeof ScrollMatch==="undefined")throw Error("video_device");
    let url,video;
    const pool=[];
    try{
      url=URL.createObjectURL(file);
      video=document.createElement("video");
      video.muted=true;video.playsInline=true;video.preload="auto";
      await waitFor(video,"loadeddata",()=>{video.src=url;});
      check();
      // MediaRecorder WebM files can omit the duration from the container.
      if(video.duration===Infinity){
        await waitFor(video,"seeked",()=>{video.currentTime=1e9;});
      }
      const duration=video.duration,W=video.videoWidth,H=video.videoHeight;
      if(!Number.isFinite(duration)||duration<=0)throw Error("video_invalid");
      if(duration>MAX_SECONDS)throw Error("video_duration");
      if(W<240||H<240||W*H>9437184||Math.max(W,H)>4096||H/W>3.4||W/H>2.4)throw Error("video_dimensions");
      const factor=Math.min(1,maxWidth/W,2600/H);
      const w=Math.round(W*factor),h=Math.round(H*factor),smallH=Math.round(WIDTH*h/w);
      const sample=canvas(WIDTH,smallH,pool),probe=canvas(WIDTH,1,pool),lines=canvas(WIDTH,1,pool);
      const alignment=canvas(144,h,pool);
      sample.imageSmoothingQuality="high";
      let prev=canvas(w,h,pool),next=canvas(w,h,pool);
      const doc=composer(w,pool,maxWidth<1080);
      const steps=Math.max(1,Math.ceil(duration*2)),end=Math.max(0,duration-.002);
      let reads=0;
      async function seek(t){
        check();
        if(++reads>1400)throw Error("video_limit");
        if(t!==video.currentTime||video.readyState<2){
          await waitFor(video,"seeked",()=>{video.currentTime=t;});
        }
        check();
        if(video.readyState<2||video.videoWidth!==W||video.videoHeight!==H)throw Error("video_dimensions");
        if(Math.abs(video.currentTime-t)>.12)throw Error("video_invalid");
      }
      const progress=(percent,phase)=>options.onProgress?.(percent,phase||(maxWidth<1080?'compact':'prepare'));
      progress(0);
      await seek(0);
      prev.drawImage(video,0,0,w,h);
      let prior=thumb(sample,prev.canvas),start=0,anchor=0;
      const timeAt=i=>i===steps?end:Math.max(0,duration*i/steps-(i%2?.109:.016));
      let first=0;
      // Screen recorders can start with black frames. Search only before the
      // first readable view. Never jump over a gap once a statement has begun.
      if(!hasInk(sample)){
        let blank=0,found=false;
        const probeAt=async t=>{
          await seek(t);
          prev.drawImage(video,0,0,w,h);
          prior=thumb(sample,prev.canvas);
          return hasInk(sample);
        };
        for(first=1;first<=steps;first++){
          const t=timeAt(first);
          progress(Math.floor((first-1)*99/steps),'search');
          if(!await probeAt(t)){blank=t;continue;}
          // Refine the start so scrolling directly after the intro does not
          // lose the first lines between two normal sampling positions.
          let visible=t;
          for(let k=0;k<5&&visible-blank>.04;k++){
            const middle=(blank+visible)/2;
            if(await probeAt(middle))visible=middle;else blank=middle;
          }
          if(!await probeAt(visible))throw Error("video_gap");
          anchor=visible;found=true;
          if(visible<t-.001)first--;
          break;
        }
        if(!found)throw Error("video_empty");
      }
      // Keep the last accepted view until enough *new* content accumulates.
      // Revisit intermediate timestamps if a quick gesture caused a jump.
      let previousTime=anchor,bounced=false;
      async function visit(t,last,depth=0,refine=true){
        await seek(t);
        next.drawImage(video,0,0,w,h);
        const sig=thumb(sample,next.canvas);
        let match=ScrollMatch.compare(prior,sig);
        if(match.kind==="uncertain"||match.kind==="move"&&match.dy<0){
          const precise=align(alignment,prev.canvas,next.canvas,h/smallH);
          if(precise)match=precise;
          else if(match.kind==="move"&&-match.dy>smallH*.18)throw Error("video_reverse");
          else match={kind:"uncertain"};
        }
        if(match.kind==="same"){anchor=t;return;}
        if(match.kind==="move"&&match.dy<0){
          // A short rebound may hide the last operation. Look for the
          // furthest confirmed position, without appending the return trip.
          if(-match.dy>smallH*.18)throw Error("video_reverse");
          if(refine&&!bounced&&!depth&&t-previousTime>.08&&-match.dy>Math.max(3,smallH*.025)){
            for(let step=1;step<=5;step++)await visit(previousTime+(t-previousTime)*step/5,true,depth,false);
            bounced=true;
          }
          return;
        }
        if(match.kind==="move"&&match.dy<smallH*.18&&!last&&!depth)return;
        let seam;
        if(match.kind==="move"&&match.dy>0){
          try{seam=join(prev.canvas,next.canvas,match,h/smallH,start,probe,lines);}
          catch(error){if(error.message!=="video_gap")throw error;}
        }
        if(!seam){
          const interval=Math.min(.5,t-anchor);
          if(depth>=3||interval<.08)throw Error("video_gap");
          const mid=t-interval/2;
          await visit(mid,false,depth+1,false);
          await visit(t,last,depth+1,false);
          return;
        }
        bounced=false;
        doc.append(prev.canvas,start,seam.end);
        start=seam.start;
        [prev,next]=[next,prev];prior=sig;anchor=t;
      }
      for(let i=first+1;i<=steps;i++){
        // Stagger timestamps deterministically: sampling a periodic list at
        // exactly one row per step can mistake movement for a pause. Avoid
        // common MP4 frame boundaries and always inspect the final frame.
        await visit(timeAt(i),i===steps);
        previousTime=timeAt(i);
        progress(Math.floor(i*99/steps));
      }
      check();
      doc.append(prev.canvas,start,h);
      const result=doc.finish();
      check();progress(100);
      return result;
    }catch(error){
      if(message(error)||error?.message==='video_output_limit')throw error;
      throw Error("video_device");
    }finally{
      if(video){video.removeAttribute("src");video.load();}
      if(url)URL.revokeObjectURL(url);
      for(const el of pool){el.width=el.height=1;}
    }
  }
  async function* parts(file,options={}){
    // Work from the original file on disk. No second MP4, audio, upload or
    // partial result. Retry only output pressure, never a discontinuity.
    let complete;
    try{complete=await prepare(file,options,file?.size>COMPACT_FILE?900:1080);}
    catch(error){
      if(error.message!=='video_output_limit')throw error;
      try{complete=await prepare(file,options,720);}
      catch(retry){if(retry.message==='video_output_limit')throw Error('video_limit');throw retry;}
    }
    for(const part of complete){
      if(options.isCurrent&&!options.isCurrent())throw Error("video_cancelled");
      yield part;
    }
  }
  return {isVideo,parts,message};
})();
if(typeof module!=="undefined"&&module.exports)module.exports=ReceiptVideo;
