import {checkC6Subtotals} from './c6-subtotals.mjs';
import {planDocumentImport} from './document-plan.mjs';
import {planPhotoStatement} from './photo-statement.mjs';
import * as categoryModule from '../../../js/transaction-categories.js';
const transactionCategories = categoryModule.default || globalThis.TransactionCategories;
export const BUCKET='receipt-documents';
const PRECISION={BRL:2,PYG:0,CLP:0,USD:2,EUR:2,GBP:2,USDT:6,USDC:6};
export const CURRENCIES=Object.keys(PRECISION);
export async function readJobRequest(request, maxBytes = 8500000) {
  if (Number(request.headers.get('content-length')) > maxBytes) throw Error('payload_too_large');
  if (!request.body) throw Error('invalid_request');
  const reader = request.body.getReader();
  let bytes = new Uint8Array(Math.min(4096, maxBytes));
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      const required = size + value.byteLength;
      if (required > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Error('payload_too_large');
      }
      if (required > bytes.length) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(required, bytes.length * 2)));
        next.set(bytes.subarray(0, size));
        bytes = next;
      }
      bytes.set(value, size);
      size = required;
    }
    const decoded = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, size));
    const body = JSON.parse(decoded);
    if (!body || Array.isArray(body) || typeof body !== 'object') throw Error('invalid_request');
    return body;
  } catch (error) {
    if (error.message === 'payload_too_large') throw error;
    throw Error('invalid_request');
  } finally {
    reader.releaseLock();
  }
}
export const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
export const names=v=>Array.isArray(v)?v.filter(x=>typeof x==='string'&&x.trim()).slice(0,40).map(x=>x.slice(0,80)):[];
export async function digest(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');}
export async function sameSecret(a,b){if(!a||!b)return false;return await digest(new TextEncoder().encode(a))===await digest(new TextEncoder().encode(b));}
export async function verifyWake(value,secret,scope='receipt-wake',now=Date.now()){
 if(!secret||typeof value!=='string')return false;
 const [stamp,nonce,signature,...extra]=value.split('.');
 if(extra.length||!/^\d{10}$/.test(stamp)||!uuid(nonce)||!/^[a-f0-9]{64}$/.test(signature)||Math.abs(now/1000-Number(stamp))>60)return false;
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
 return crypto.subtle.verify('HMAC',key,Uint8Array.from(signature.match(/../g),s=>parseInt(s,16)),new TextEncoder().encode(scope+'.'+stamp+'.'+nonce));
}
export function bytesToBase64(bytes){let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s);}
// A third look may complete a partial photo, but it must never replace an
// already usable row with a different amount, date or receipt reference.
function corroborates(previous, current){
 const entries=current?.photoPlan?.entries;
 if(!Array.isArray(entries))return false;
 const remaining=entries.filter(e=>e?.tx).map(e=>e.tx);
 for(const {tx} of previous.photoPlan.entries){
  if(!tx)continue;
  const index=remaining.findIndex(t=>t.amount===tx.amount&&t.currency===tx.currency&&t.type===tx.type&&
   t.date===tx.date&&t.installment===tx.installment&&t.cashback?.amount===tx.cashback?.amount&&
   t.cashback?.currency===tx.cashback?.currency&&t.referenceId===tx.referenceId&&t.account===tx.account&&
   typeof t.desc==='string'&&typeof tx.desc==='string'&&t.desc.trim().toLowerCase()===tx.desc.trim().toLowerCase());
  if(index<0)return false;
  remaining.splice(index,1);
 }
 return remaining.length>0 && entries.length>=previous.photoPlan.entries.length;
}
// Manual confirmations and pending PDF reads can arrive independently of the
// current document reader. Verify each monetary field before the commit RPC.
function validAmount(value,currency){
 if(typeof currency!=='string'||!Object.hasOwn(PRECISION,currency)||!Number.isFinite(value)||value<=0)return false;
 const digits=PRECISION[currency];
 return Number.isSafeInteger(Math.round(value*10**digits)) && Number(value.toFixed(digits))===value;
}
function calendarDate(value) {
 return typeof value==='string' && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) &&
   Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value;
}
export function cleanTransactions(txs){
 if(!Array.isArray(txs)||!txs.length||txs.length>10000)throw Error('invalid_transactions');
 return txs.map(t=>{
  if(!t||!calendarDate(t.date)||!validAmount(t.amount,t.currency)||!['receita','despesa'].includes(t.type)||typeof t.desc!=='string'||!t.desc.trim())throw Error('invalid_transaction');
  if(t.totalValue!=null&&!validAmount(t.totalValue,t.currency))throw Error('invalid_transaction');
  if(t.cashback!=null&&!validAmount(t.cashback.amount,t.cashback.currency))throw Error('invalid_transaction');
  if(t.installment!=null&&t.installment!==''){
   const part=typeof t.installment==='string' && /^(\d{1,3})\/(\d{1,3})$/.exec(t.installment);
   if(!part||+part[1]<1||+part[2]<2||+part[1]>+part[2])throw Error('invalid_transaction');
  }
  const out={date:t.date,desc:t.desc.trim().slice(0,1000),amount:t.amount,currency:t.currency,type:t.type,category:String(t.category||'Outros').slice(0,80),account:String(t.account||'').slice(0,100),groupId:t.groupId?String(t.groupId).slice(0,160):null,fixed:t.fixed===true,installment:t.installment||null,totalValue:t.totalValue??null};
  if(t.cashback)out.cashback={amount:t.cashback.amount,currency:t.cashback.currency};
  for(const k of ['referenceId','sourceEvidence'])if(typeof t[k]==='string')out[k]=t[k].slice(0,2000);
  if(Number.isInteger(t.sourcePage)&&t.sourcePage>0&&t.sourcePage<=120)out.sourcePage=t.sourcePage;
  for(const key of ['billDueDate','billClosingDate']) {
   const date=t[key];
   if(calendarDate(date))out[key]=date;
  }
  if(out.billDueDate || out.billClosingDate)out.billDateObserved=t.billDateObserved===true;
  if(out.billDateObserved && Number.isInteger(t.cardBestPurchaseDay) && t.cardBestPurchaseDay>=1 && t.cardBestPurchaseDay<=31)out.cardBestPurchaseDay=t.cardBestPurchaseDay;
  if(t.creditKind==='card_payment' && t.type==='receita')out.creditKind=t.creditKind;
  if(t.categoryEdited===true && typeof t.category==='string' && t.category.trim())out.categoryEdited=true;
  if(['card','transfer','card_payment'].includes(t.c6Section))out.c6Section=t.c6Section;
  if (t.seriesKey != null || t.purchaseDate != null) {
   const key=t.seriesKey, date=t.purchaseDate;
   if (typeof key!=='string' || !key.startsWith('c6:v1:') || key.length>2000 || !out.installment ||
       !calendarDate(date)) throw Error('invalid_transaction');
   out.seriesKey=key;
   out.purchaseDate=date;
   if (t.groupId===key) out.groupId=null;
  }
  if(t.dateEstimated===true&&t.dateEstimate&&typeof t.dateEstimate==='object'){out.dateEstimated=true;out.dateEstimate=JSON.parse(JSON.stringify(t.dateEstimate).slice(0,2000));}
  return out;
 });
}
export function createBackend({url,serviceKey,publicKey,fetcher=fetch}){
 const adminHeaders={apikey:serviceKey,Authorization:'Bearer '+serviceKey};
 async function admin(path,options={}){
  const r=await fetcher(url+path,{...options,headers:{...adminHeaders,...options.headers},redirect:'error',signal:options.signal||AbortSignal.timeout(20000)});
  if(!r.ok){const e=await r.json().catch(()=>({}));const allowed=['folder_not_linked','active_job_limit','receipt_daily_limit','job_not_found','job_not_ready','invalid_transaction','retry_unavailable','upload_incomplete','job_too_large','c6_series_changed','c6_coverage_mismatch'];throw Error(allowed.includes(e.message)?e.message:'storage_unavailable');}
  if(r.status===204)return null;return r.json();
 }
 const rpc=(name,args={})=>admin('/rest/v1/rpc/'+name,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)});
 const patch=(table,filter,body)=>admin('/rest/v1/'+table+'?'+filter,{method:'PATCH',headers:{'Content-Type':'application/json',Prefer:'return=representation'},body:JSON.stringify(body)});
 async function authenticate(req){
  const token=req.headers.get('authorization');if(!token?.startsWith('Bearer '))throw Error('login_required');
  const r=await fetcher(url+'/auth/v1/user',{headers:{apikey:publicKey,Authorization:token},signal:AbortSignal.timeout(10000),redirect:'error'});
  if(!r.ok)throw Error(r.status===401||r.status===403?'login_required':'auth_unavailable');const u=await r.json();if(!uuid(u.id))throw Error('login_required');return u.id;
 }
 async function jobFor(user,id){
  if(!uuid(id))throw Error('job_not_found');
  const rows=await admin('/rest/v1/receipt_jobs?id=eq.'+id+'&user_id=eq.'+user+'&expires_at=gt.'+encodeURIComponent(new Date().toISOString())+'&select=*');
  if(!rows.length)throw Error('job_not_found');return rows[0];
 }
 const pages=id=>admin('/rest/v1/receipt_job_pages?job_id=eq.'+id+'&order=page_index&select=*');
 async function workerToken(){const rows=await admin('/rest/v1/receipt_worker_config?id=eq.true&select=token');return rows[0]?.token;}
 async function wake(){
  const token=await workerToken();if(!token)return;
  await fetcher(url+'/functions/v1/receipt-jobs',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{"action":"work"}',signal:AbortSignal.timeout(10000),redirect:'error'});
 }
 async function removeExpiredJob(id,now){
   const paths=await admin('/rest/v1/receipt_job_pages?job_id=eq.'+id+'&select=object_path');
   // Storage API deletes the physical objects; deleting storage.objects via SQL would leak blobs.
   if(paths.length)await admin('/storage/v1/object/'+BUCKET,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({prefixes:paths.map(p=>p.object_path)})});
   await admin('/rest/v1/receipt_jobs?id=eq.'+id+'&expires_at=lte.'+now,{method:'DELETE'});
 }
 async function cleanup(){
  const now=encodeURIComponent(new Date().toISOString());
  const expired=await admin('/rest/v1/receipt_jobs?expires_at=lte.'+now+'&select=id&limit=20');
  for(const j of expired)await removeExpiredJob(j.id,now);
 }
 async function previousImageHeading(page){
   if(!page.media_type?.startsWith('image/')||!page.document_id||!(page.context?.pageStart>1))return null;
   // Fetch just the heading evidence from earlier pieces of this file in this job.
   const path='/rest/v1/receipt_job_pages?job_id=eq.'+page.job_id+'&document_id=eq.'+encodeURIComponent(page.document_id)+
     '&media_type=eq.'+encodeURIComponent(page.media_type)+'&page_index=lt.'+page.page_index+'&order=page_index.desc&select=context,checked:result->visualContext,draft:first_result->visualContext';
   const parts=await admin(path);
   let expected=page.context.pageStart-1;
   for(const part of parts){
     const evidence=part.checked??part.draft;
     if(part.context?.pageStart!==expected-- || part.context?.totalPages!==page.context.totalPages || !evidence?.complete)return null;
     if(typeof evidence.lastHeading==='string')return evidence.lastHeading.slice(0,100);
   }
   return null;
 }
 async function includeReadyDocument() {
   const job=await rpc('receipt_claim_auto_document');
   if(!job?.id)return false;
   const path='/rest/v1/pastas?user_id=eq.'+encodeURIComponent(job.user_id)+'&id=eq.'+encodeURIComponent(job.folder_id)+'&select=updated_at,data';
   const [ps,folders]=await Promise.all([pages(job.id),admin(path)]);
   if(folders.length!==1)throw Error('folder_not_linked');
   const folder=folders[0];
   if(!Array.isArray(folder.data?.transactions))throw Error('invalid_folder');
   const plan=planDocumentImport({pages:ps,existing:folder.data.transactions,categories:job.categories,
     defaultCategory:ps[0]?.context?.documentCategory});
   const eligible=[];
   let skipped=plan.skipped;
   for(const t of plan.transactions){
     try{eligible.push(cleanTransactions([t])[0]);}catch(e){if(e.message!=='invalid_transaction')throw e;skipped++;}
   }
   if(eligible.length>10000){
     skipped+=eligible.length;eligible.length=0;
     plan.blockedDocuments.push({label:'Documento',reason:'O lote excede 10.000 lançamentos. Divida o arquivo para incluir.'});
   }
   const full=plan.statements.length>0;
   const notice={duplicates:plan.duplicates,excluded:plan.excluded,skipped,blockedDocuments:plan.blockedDocuments,
     ...(full?{statements:plan.statements,sourceRefs:plan.sourceRefs,matches:plan.matches,requireFullCoverage:true}:{})};
   const reread=()=>rpc('receipt_retry_document_coverage',{p_user:job.user_id,p_job:job.id,p_version:folder.updated_at});
   if(plan.coverageError || skipped || plan.blockedDocuments.length || eligible.length!==plan.transactions.length) {
     await reread();
     return true;
   }
   try {
     await rpc('receipt_finish_auto_document',{p_user:job.user_id,p_job:job.id,p_version:folder.updated_at,
       p_txs:eligible,p_notice:notice});
   } catch(e) {
     if(!full || !['c6_coverage_mismatch','c6_series_changed'].includes(e.message))throw e;
     await reread();
   }
   return true;
 }
 async function applyPhotoHistory(page,result,categories) {
   const entries=result.photoPlan?.entries;
   if(page.context?.photoAuto!==true || page.context.photoCategory || !['automatic','compared'].includes(result.reviewMode) ||
      !Array.isArray(entries) || !entries.some(entry=>entry.tx)) return;
   const [job]=await admin('/rest/v1/receipt_jobs?id=eq.'+encodeURIComponent(page.job_id)+'&select=user_id,folder_id');
   if(!job)return;
   const [folder]=await admin('/rest/v1/pastas?user_id=eq.'+encodeURIComponent(job.user_id)+'&id=eq.'+encodeURIComponent(job.folder_id)+'&select=transactions:data->transactions');
   if(!Array.isArray(folder?.transactions))return;
   const history=transactionCategories.buildHistory(folder.transactions);
   for(const [index,entry] of entries.entries()){
     if(!entry.tx)continue;
     entry.tx.category=transactionCategories.classify(entry.tx,{categories,suggested:entry.tx.category,history});
     if(result.itens[index])result.itens[index].categoria=entry.tx.category;
   }
 }
 // A leased page can be claimed again only after the current worker has
 // released it. The job stays in processing, so the existing scheduler and
 // the original upload, ownership and expiry checks still apply.
 async function recheckPhoto(p,result){
  const entries=result?.photoPlan?.entries;
  if(p.context?.photoAuto!==true || !p.media_type?.startsWith('image/') ||
     !Array.isArray(entries) || !entries.some(entry=>!entry?.tx))return false;
  if(!p.first_result){
    if(result.reviewMode==='automatic')result.reviewMode='pending';
    return false;
  }
  if(p.audit_retries!==0 || result.reviewMode!=='compared' || !uuid(p.lease_token))return false;
  const filter='job_id=eq.'+p.job_id+'&page_index=eq.'+p.page_index+'&lease_token=eq.'+p.lease_token+
    '&audit_retries=eq.0&result=is.null&lease_until=gt.'+encodeURIComponent(new Date().toISOString())+'&select=page_index';
  await patch('receipt_job_pages',filter,{first_result:result,audit_retries:1,attempts:0,
    lease_token:null,lease_until:null,error_code:null,next_attempt_at:new Date().toISOString()});
  // If no row matched, the lease expired or another worker took over.
  // Neither case authorizes this worker to finalize the stale page.
  return true;
 }
 // A successful, finalized read is evidence the configured provider works
 // again. Resume only earlier automatic photos for this owner and folder.
 // The locked retry RPC preserves completed pages and rejects lost races.
 async function recoverBlockedPhotos(id){
  if(!uuid(id))return;
  const [source]=await admin('/rest/v1/receipt_jobs?id=eq.'+id+'&status=in.(ready,committed)&select=user_id,folder_id,created_at');
  if(!uuid(source?.user_id)||!source.folder_id||!source.created_at)return;
  const previous=await admin('/rest/v1/receipt_jobs?user_id=eq.'+source.user_id+'&folder_id=eq.'+encodeURIComponent(source.folder_id)+
   '&created_at=lt.'+encodeURIComponent(source.created_at)+'&expires_at=gt.'+encodeURIComponent(new Date().toISOString())+
   '&status=eq.error&retry_count=lt.2&photo_notice=is.null&document_auto=eq.false&committed_transactions=is.null&extra_rows=eq.[]'+
   '&select=id,user_id,folder_id,total_pages,receipt_job_pages(media_type,uploaded,auto:context->photoAuto,error_code,lease_token)&order=created_at.asc&limit=2');
  const credentials=new Set(['chave_ia_recusada','configuracao_ia']);
  for(const job of previous){
   const rows=job.receipt_job_pages;
   if(job.user_id!==source.user_id||job.folder_id!==source.folder_id||job.id===id||!uuid(job.id)||
      !Array.isArray(rows)||rows.length!==job.total_pages||!rows.some(r=>credentials.has(r.error_code))||
      !rows.every(r=>r.uploaded===true&&r.auto===true&&r.media_type?.startsWith('image/')&&!r.lease_token&&
       (!r.error_code||credentials.has(r.error_code))))continue;
   await rpc('receipt_retry',{p_user:source.user_id,p_id:job.id});
  }
 }
 // Reconstruct from the private, completed job and the owner's folder only.
 // Neither clients nor operator requests supply transactions or a user ID.
 async function reconcilePhoto(id,mode,expected){
  if(!uuid(id)||!['preview','apply','auto'].includes(mode))throw Error('invalid_request');
  const path='/rest/v1/receipt_jobs?id=eq.'+id+'&expires_at=gt.'+encodeURIComponent(new Date().toISOString())+
   '&select=id,user_id,folder_id,status,total_pages,photo_notice,document_auto,extra_rows,categories,committed_at';
  const [j]=await admin(path);
  if(!j||j.id!==id||!uuid(j.user_id)||!j.folder_id)return {state:'missing'};
  if(j.status==='committed')return {state:'already_committed'};
  const notice=j.photo_notice;
  if(j.status!=='ready'||j.total_pages<2||j.document_auto||j.committed_at||j.extra_rows?.length!==0||
     !notice?.pending?.length||notice.items?.length!==0||notice.duplicates!==0||notice.excluded!==0||'problem' in notice)
     return {state:'ineligible'};
  const ps=await pages(id);
  if(ps.length!==j.total_pages||ps.some(p=>p.job_id!==id||!p.uploaded||!/^[0-9a-f]{64}$/.test(p.sha256)))return {state:'pages'};
  const folders=await admin('/rest/v1/pastas?user_id=eq.'+j.user_id+'&id=eq.'+encodeURIComponent(j.folder_id)+
    '&select=updated_at,transactions:data->transactions');
  const folder=folders[0];
  if(folders.length!==1||!folder.updated_at||!Array.isArray(folder.transactions))return {state:'folder'};
  const plan=planPhotoStatement({pages:ps,existing:folder.transactions,categories:j.categories});
  if(plan.reason)return {state:plan.reason};
  if(plan.rows+plan.fragments!==notice.pending.length)return {state:'coverage'};
  const txs=plan.transactions.length?cleanTransactions(plan.transactions):[];
  const encode=value=>new TextEncoder().encode(JSON.stringify(value));
  const frequencies=new Map();
  for(const [i,tx] of txs.entries()){
   const source=plan.sources[i];
   if(!source)continue;
   const row=await digest(encode([tx.date,tx.type,tx.currency,tx.amount,tx.desc.trim().toLowerCase(),tx.referenceId||'',tx.installment||'']));
   const key=source.hash+row,occurrence=(frequencies.get(key)||0)+1;
   frequencies.set(key,occurrence);
   tx.photoSource={hash:source.hash,row,occurrence};
  }
  const args={p_user:j.user_id,p_id:id,p_version:folder.updated_at,p_txs:txs,p_matched:plan.matched,
    p_rows:plan.rows,p_fragments:plan.fragments};
  const printed=plan.sources.filter(Boolean).length;
  const counts={rows:plan.rows,fragments:plan.fragments,expenses:plan.expenses,subtotals:plan.subtotals,
   matched:plan.matched.length,rounding:plan.rounding,anchors:plan.anchors,printed,adjacent:txs.length-printed};
  if(mode!=='auto'){
   const snapshot=await digest(encode(args));
   if(mode==='preview')return {state:'preview',...counts,snapshot};
   if(expected!==snapshot)return {state:'changed'};
  }
  const committed=await rpc('receipt_finish_photo_statement',args);
  const [saved]=await admin(path);
  if(committed!=='committed'||saved?.status!=='committed'||saved.photo_notice?.fragments!==plan.fragments||
     saved.photo_notice?.duplicates!==counts.matched||saved.photo_notice?.pending?.length!==0||
     saved.photo_notice?.items?.length!==txs.length)return {state:'changed'};
  return {state:'committed',...counts};
 }
 async function finishRead(p,result){
  const accepted=await rpc('receipt_finish',{p_job:p.job_id,p_index:p.page_index,p_lease:p.lease_token,p_result:result});
  if(accepted===true&&p.context?.photoAuto===true&&p.context.totalPages>1&&result.reviewMode==='compared'&&
    Array.isArray(result.photoPlan?.entries)&&result.photoPlan.entries.some(e=>!e?.tx)){
   await reconcilePhoto(p.job_id,'auto').catch(()=>console.warn('receipt_statement_unavailable'));
  }
  return accepted;
 }
 async function work(){
  // A cleanup outage must not stop reading; the next cron run retries deletion.
  await cleanup().catch(()=>console.warn('receipt_cleanup_retry'));
  const applied=await includeReadyDocument().catch(()=>{console.warn('receipt_document_retry');return false;});
  const task=await rpc('receipt_claim');if(!task){if(applied)await wake();return;}
  const p=task.page;
  try{
   const r=await fetcher(url+'/storage/v1/object/'+BUCKET+'/'+p.object_path,{headers:adminHeaders,signal:AbortSignal.timeout(15000),redirect:'error'});
   if(!r.ok)throw Error('arquivo_indisponivel');
   const bytes=new Uint8Array(await r.arrayBuffer());if(bytes.length!==p.byte_size||await digest(bytes)!==p.sha256)throw Error('arquivo_invalido');
   const token=await workerToken();
   let sourceHeader;
   if(p.media_type==='application/pdf'&&p.context?.pageStart>1&&typeof p.document_id==='string'){
    // Only the first page of this exact file in this exact private job can
    // supply header context. It is parsed on the server, never imported again.
    const refs=await admin('/rest/v1/receipt_job_pages?job_id=eq.'+p.job_id+'&document_id=eq.'+encodeURIComponent(p.document_id)+'&order=page_index.asc&limit=1&select=object_path,byte_size,sha256,media_type,context');
    const ref=refs[0];
    if(ref?.context?.pageStart===1&&ref.media_type==='application/pdf'&&ref.byte_size<=196608&&ref.byte_size+p.byte_size<=3150000){
     const headerFile=await fetcher(url+'/storage/v1/object/'+BUCKET+'/'+ref.object_path,{headers:adminHeaders,signal:AbortSignal.timeout(15000),redirect:'error'});
     if(!headerFile.ok)throw Error('arquivo_indisponivel');
     const headerBytes=new Uint8Array(await headerFile.arrayBuffer());
     if(headerBytes.length!==ref.byte_size||await digest(headerBytes)!==ref.sha256)throw Error('arquivo_invalido');
     sourceHeader=bytesToBase64(headerBytes);
    }
   }
   const previousHeading=await previousImageHeading(p);
   const first=p.context?.photoAuto===true && p.first_result?.photoPlan ? {
    itens:p.first_result.itens,excluded:p.first_result.excluded,partial:p.first_result.partial,
    avisos:p.first_result.avisos?.length?['recheck']:[]
   }:p.first_result;
   const body=JSON.stringify({image:{media_type:p.media_type,data:bytesToBase64(bytes)},documentContext:p.context,...(sourceHeader?{sourceHeader}:{}),...(previousHeading?{previousHeading}:{}),first,categories:task.categories,cards:task.cards,mode:p.quick?'quick':'full'});
   if(body.length>4400000)throw Error('page_too_dense');
   const read=await fetcher('https://financas-yg.vercel.app/api/receipt-worker',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body,signal:AbortSignal.timeout(115000),redirect:'error'});
   let result=await read.json();
   if(!read.ok)throw Error(read.status===502 && result.error==='configuracao_ia'?'chave_ia_recusada':result.error||'leitura_indisponivel');
   if(!await recheckPhoto(p,result)){
    if(p.audit_retries===1 && p.context?.photoAuto===true && p.first_result?.reviewMode==='compared' &&
       Array.isArray(p.first_result.photoPlan?.entries) && !corroborates(p.first_result,result))result=p.first_result;
    await applyPhotoHistory(p,result,task.categories);
    const accepted=await finishRead(p,result);
    if(accepted===true && result.provider==='openai' && result!==p.first_result &&
       ['automatic','compared'].includes(result.reviewMode)){
      await recoverBlockedPhotos(p.job_id).catch(()=>console.warn('receipt_recovery_unavailable'));
    }
   }
  }catch(e){
   const allowed=['saldo_ia','configuracao_ia','chave_ia_recusada','resposta_incompleta','tempo_ia','page_too_dense','arquivo_indisponivel','arquivo_invalido'];
   const error=allowed.includes(e.message)?e.message:'leitura_indisponivel';
   // receipt_claim returns the counter BEFORE this attempt. If the optional
   // comparison fails three times, keep the independently validated rows.
   if((p.attempts===2 || error==='page_too_dense') && p.audit_retries===1 && p.context?.photoAuto===true &&
      p.first_result?.reviewMode==='compared' && Array.isArray(p.first_result.photoPlan?.entries) &&
      ['tempo_ia','resposta_incompleta','leitura_indisponivel','page_too_dense'].includes(error)){
     await finishRead(p,p.first_result);
   }else{
     await rpc('receipt_finish',{p_job:p.job_id,p_index:p.page_index,p_lease:p.lease_token,p_error:error});
   }
  }
  // Stop the chain when no eligible task remains. Cron also recovers abandoned leases.
  await wake();
 }
 async function userAction(user,body){
  if(body.action==='create'){
   if(!uuid(body.id)||typeof body.folder!=='string'||body.folder.length>160||!Array.isArray(body.pages)||body.pages.length>120||!body.pages.length)throw Error('invalid_job');
   const manifest=body.pages.map(p=>{
    if(!p||!['application/pdf','image/jpeg','image/png','image/webp'].includes(p.mediaType)||!Number.isInteger(p.bytes)||p.bytes<1||p.bytes>3150000||!/^[a-f0-9]{64}$/.test(p.sha256)||typeof p.label!=='string'||typeof p.documentId!=='string'||!p.context||!Number.isInteger(p.context.pageStart)||p.context.pageStart!==p.context.pageEnd||!Number.isInteger(p.context.totalPages)||p.context.pageStart<1||p.context.pageStart>p.context.totalPages||p.context.totalPages>120)throw Error('invalid_page');
    return {...p,quick:body.pages.length<=3&&body.pages.every(x=>x.mediaType!=='application/pdf')};
   });
   const id=await rpc('receipt_create',{p_user:user,p_id:body.id,p_folder:body.folder,p_pages:manifest,p_categories:names(body.categories),p_cards:names(body.cards),p_extra:Array.isArray(body.extraRows)?body.extraRows:[]});return {id};
  }
  if(body.action==='list'){
   if(typeof body.folder!=='string'||body.folder.length>160)throw Error('invalid_job');
   return {jobs:await rpc('receipt_list',{p_user:user,p_folder:body.folder})};
  }
  const j=await jobFor(user,body.id);
  if(body.action==='discard'&&['uploading','ready','error','committed'].includes(j.status)){
   const now=new Date().toISOString();
   // Expire atomically before removing files: stale previews cannot commit.
   // If a concurrent confirmation changed the status, ask for a fresh view.
   const changed=await patch('receipt_jobs','id=eq.'+j.id+'&user_id=eq.'+user+'&status=eq.'+j.status+'&expires_at=gt.'+encodeURIComponent(now),{expires_at:now});
   if(!changed?.length)throw Error('job_not_ready');
   // Once hidden and inaccessible, storage failures are retried by cleanup.
   await removeExpiredJob(j.id,encodeURIComponent(now)).catch(()=>console.warn('receipt_cleanup_retry'));
   return {discarded:true};
  }
  if(body.action==='get'){
   const ps=await pages(j.id);
   return {job:j,pages:ps,statementError:j.status==='ready'?checkC6Subtotals(ps):null};
  }
  if(body.action==='upload-manifest'){
   const missing=j.status==='uploading'?await admin('/rest/v1/receipt_job_pages?job_id=eq.'+j.id+'&uploaded=eq.false&order=page_index&select=page_index,media_type,sha256,byte_size,label'):[];
   return {status:j.status,folder:j.folder_id,missing};
  }
  if(body.action==='upload'){
   const ps=await admin('/rest/v1/receipt_job_pages?job_id=eq.'+j.id+'&page_index=eq.'+Number(body.index)+'&select=*'),p=ps[0];
   if(!p||typeof body.data!=='string'||body.data.length>4200000||!/^[A-Za-z0-9+/]+={0,2}$/.test(body.data))throw Error('invalid_page');
   const bytes=Uint8Array.from(atob(body.data),c=>c.charCodeAt(0));if(bytes.length!==p.byte_size||await digest(bytes)!==p.sha256)throw Error('invalid_page');
   if(j.status!=='uploading'){
    if(p.uploaded)return {uploaded:true,status:j.status};
    throw Error('upload_closed');
   }
   if(!p.uploaded){
    const r=await fetcher(url+'/storage/v1/object/'+BUCKET+'/'+p.object_path,{method:'POST',headers:{...adminHeaders,'Content-Type':p.media_type,'x-upsert':'false'},body:bytes,signal:AbortSignal.timeout(45000),redirect:'error'});
    if(!r.ok){
     // A retry after a lost response can find the immutable object already uploaded.
     const old=await fetcher(url+'/storage/v1/object/'+BUCKET+'/'+p.object_path,{headers:adminHeaders,signal:AbortSignal.timeout(15000)});
     if(!old.ok||await digest(new Uint8Array(await old.arrayBuffer()))!==p.sha256)throw Error('upload_failed');
    }
    try{await jobFor(user,j.id);}catch(e){if(e.message==='job_not_found')await admin('/storage/v1/object/'+BUCKET,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({prefixes:[p.object_path]})});throw e;}
   }
   const status=await rpc('receipt_verify_upload',{p_user:user,p_id:j.id,p_index:p.page_index});
   return {uploaded:true,status};
  }
  if(body.action==='submit')return {status:await rpc('receipt_submit',{p_user:user,p_id:j.id})};
  if(body.action==='retry')return {status:await rpc('receipt_retry',{p_user:user,p_id:j.id})};
  if(body.action==='commit'){
   if(j.document_auto && j.status==='ready')throw Error('automatic_in_progress');
   if(j.status==='ready'){
    const proof=await admin('/rest/v1/receipt_job_pages?job_id=eq.'+j.id+'&order=page_index&select=document_id,context,statement:result->statementCheck,partial:result->partial,items:result->itens,excluded:result->excluded');
    const ps=proof.map(p=>({...p,result:{statementCheck:p.statement,partial:p.partial,itens:p.items||[],excluded:p.excluded}}));
    if(checkC6Subtotals(ps))throw Error('c6_statement_incomplete');
   }
   return rpc('receipt_commit',{p_user:user,p_id:j.id,p_txs:cleanTransactions(body.transactions)});
  }
  throw Error('invalid_action');
 }
 return {authenticate,userAction,workerToken,work,wake,cleanup,reconcilePhoto};
}
