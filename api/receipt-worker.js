'use strict';
const {timingSafeEqual}=require('node:crypto');
const {readPage,MODEL}=require('../server/document-reader.cjs');
const {photoPlan}=require('../server/receipt-photo.cjs');
function configuredKey(){
 const primary=process.env.OPENAI_API_KEY?.trim();
 const value=primary||process.env.OPENAI_KEYZAO?.trim()||'';
 // Tolerate a pasted assignment or a bearer prefix, never switch keys after a refusal.
 const bare=value.replace(/^OPENAI_API_KEY\s*=\s*/,'').replace(/^(['"])(.*)\1$/,'$2').replace(/^Bearer\s+/i,'').trim();
 return {key:bare,source:primary?'primary':'legacy'};
}
async function checkService(res){
 const {key,source}=configuredKey();
 const send=state=>res.status(200).json({state,source});
 if(!key)return send('missing');
 if(!/^sk-[A-Za-z0-9_-]+$/.test(key))return send('format');
 try{
  const r=await fetch('https://api.openai.com/v1/models/'+encodeURIComponent(MODEL),{
   method:'GET',headers:{Authorization:'Bearer '+key},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(9000)
  });
  if(r.ok)return send((await r.json()).id===MODEL?'available':'unavailable');
  if(r.status===401){
   const code=(await r.json().catch(()=>null))?.error?.code;
   return send(code==='invalid_api_key'?'invalid_key':code==='ip_not_authorized'?'ip_denied':'unauthorized');
  }
  return send(r.status===403?'restricted':r.status===404?'model_unavailable':'unavailable');
 }catch{return send('unavailable');}
}
module.exports=async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='POST')return res.status(405).json({error:'method'});
 const expected=process.env.RECEIPT_WORKER_SECRET;
 const got=typeof req.headers.authorization==='string'?req.headers.authorization:'';
 const wanted='Bearer '+expected;
 if(!expected||Buffer.byteLength(got)!==Buffer.byteLength(wanted)||!timingSafeEqual(Buffer.from(got),Buffer.from(wanted)))return res.status(401).json({error:'unauthorized'});
 try{
  const body=typeof req.body==='string'?JSON.parse(req.body):req.body;
  if(body?.action==='provider-status'&&Object.keys(body).length===1)return checkService(res);
  const image=body?.image,c=body?.documentContext,first=body?.first||null;
  if(!image||!['application/pdf','image/jpeg','image/png','image/webp'].includes(image.media_type)||typeof image.data!=='string'||image.data.length>4200000||!image.data.length||!/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)||!c||!Number.isInteger(c.pageStart)||!Number.isInteger(c.totalPages)||c.pageStart!==c.pageEnd||c.pageStart<1||c.pageStart>c.totalPages||c.totalPages>120)return res.status(400).json({error:'invalid_page'});
  if(first&&(!Array.isArray(first.itens)||first.itens.length>500||JSON.stringify(first).length>1000000))return res.status(400).json({error:'invalid_draft'});
  const {key}=configuredKey();
  if(!key)return res.status(503).json({error:'configuracao_ia'});
  const sourceHeader=body.sourceHeader;
  if(sourceHeader!==undefined&&(image.media_type!=='application/pdf'||c.pageStart<=1||typeof sourceHeader!=='string'||!sourceHeader.length||sourceHeader.length>262144||sourceHeader.length+image.data.length>4200000||!/^[A-Za-z0-9+/]*={0,2}$/.test(sourceHeader)))return res.status(400).json({error:'invalid_header'});
  const names=v=>Array.isArray(v)?v.filter(x=>typeof x==='string').slice(0,40).map(x=>x.slice(0,80)):[];
  const categories=names(body.categories);
  const previousHeading=c.pageStart>1 && image.media_type.startsWith('image/') && typeof body.previousHeading==='string'?body.previousHeading.slice(0,100):null;
  const result=await readPage({image,categories,cards:names(body.cards),context:c,first,sourceHeader,previousHeading,mode:body.mode==='quick'&&!first&&image.media_type!=='application/pdf'?'quick':'full',timeoutMs:105000},key);
  if (c.photoAuto === true && image.media_type.startsWith('image/')) result.photoPlan=photoPlan(result,c,categories);
  return res.status(200).json(result);
 }catch(e){return res.status(502).json({error:['saldo_ia','configuracao_ia','resposta_incompleta','page_too_dense'].includes(e.message)?e.message:e.name==='TimeoutError'?'tempo_ia':'leitura_indisponivel'});}
};
