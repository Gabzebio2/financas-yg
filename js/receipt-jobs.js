/* Private receipt jobs survive closing the browser. New photos carry the automatic inclusion intent. */
'use strict';
const ReceiptJobs=(()=>{
 const URL='https://mhgagjhwsjjjwwvopjgu.supabase.co/functions/v1/receipt-jobs';
 let timer=null,version=0,lastOwner=null,lastFolder=null,busy=false,uploading=false;
 let rendered=null,lastJobs=[],resumeTarget=null;
 let seenPhotos=new Set(),syncedJobs=new Set(),retrySyncAfter=0;
 const photoKey=()=> 'fyg:photo-notices:'+owner()+':'+folder();
 function loadSeen(){
  try{seenPhotos=new Set(JSON.parse(localStorage.getItem(photoKey())||'[]'));}catch{seenPhotos=new Set();}
  syncedJobs=new Set();retrySyncAfter=0;
 }
 // A foto já foi processada. A API mantém "ready" só para permitir uma
 // correção posterior das exceções, sem repetir as inclusões automáticas.
 const photoResult=j=>j.status==='ready'&&!j.document_auto&&Array.isArray(j.photo_notice?.pending);
 const finishedJob=j=>j.status==='committed'||photoResult(j);
 const needsReview=j=>j.status==='ready'&&!j.document_auto&&!photoResult(j);
 const unread=j=>finishedJob(j)&&(j.photo_notice||j.document_notice)&&!seenPhotos.has(j.id);
 function photoDetails(j){
  const notice=j.photo_notice;
  if(!notice||j.status==='error')return '';
  const items=Array.isArray(notice.items)?notice.items:[], pending=Array.isArray(notice.pending)?notice.pending:[];
  const list=items.map(t=>`<li>${escapeHtml(t.desc)} · ${t.type==='receita'?'Entrada':'Saída'} ${escapeHtml(fmtMoney(t.amount,t.currency))} ${escapeHtml(t.currency)}</li>`).join('');
  const exceptions=pending.map(x=>`<li>${escapeHtml(x?.name||'Foto')} · ${escapeHtml(x?.reason||'Dados insuficientes')}</li>`).join('');
  const skipped=pending.length===1?'1 item não incluído automaticamente':pending.length+' itens não incluídos automaticamente';
  const notes=[notice.problem,notice.duplicates&&`${notice.duplicates} já registrado(s)`,notice.excluded&&`${notice.excluded} fora de receitas e despesas`,j.photo_corrected_count&&`${j.photo_corrected_count} incluído(s) após ajuste`].filter(Boolean);
  return (list?`<ul class="receipt-item-list">${list}</ul>`:'')+(exceptions?`<details><summary>${skipped} · Ver motivos</summary><ul class="receipt-item-list">${exceptions}</ul></details>`:'')+(notes.length?`<small>${escapeHtml(notes.join(' · '))}</small>`:'');
 }
 function documentDetails(n){
  if(!n)return '';
  if(n.coverageIssue)return `<small>${escapeHtml(n.reason)}</small>`;
  const counts=[n.duplicates && `${n.duplicates} já na pasta`,n.skipped && `${n.skipped} sem correspondência segura`,n.excluded && `${n.excluded} fora dos lançamentos`].filter(Boolean);
  const cycles=(n.statements || []).map(s=>{
   const fields=[['Fechamento',s.closingDate&&fmtDate(s.closingDate)],['Vencimento',s.dueDate&&fmtDate(s.dueDate)],['Melhor dia para comprar',s.bestPurchaseDay && 'Dia '+s.bestPurchaseDay]].filter(([,v])=>v);
   let heading=s.rows+' movimentos na fatura';
   if(/^\d{4}-(0[1-9]|1[0-2])$/.test(s.accountingMonth) && Number.isSafeInteger(s.expenseCents)){
    const month=new Date(s.accountingMonth+'-01T12:00:00Z').toLocaleDateString('pt-BR',{month:'long',year:'numeric',timeZone:'UTC'});
    heading=s.rows+' movimentos em '+month;
    const totals=[['Despesas da fatura',s.expenseCents]];
    if(s.refundCents>0){
     totals.push(['Créditos do cartão',s.refundCents],['Despesas após créditos do cartão',s.expenseCents-s.refundCents]);
    }
    if(s.paymentCents>0)totals.push(['Pg recebido',s.paymentCents]);
    const otherCredits=s.creditCents-s.refundCents-s.paymentCents;
    if(otherCredits>0)totals.push(['Outros recebimentos',otherCredits]);
    fields.unshift(...totals.map(([name,cents])=>[name,fmtMoney(cents/100,'BRL')]));
   }
   return `<div class="receipt-cycle"><strong>${escapeHtml((n.statements.length>1?s.label+' · ':'')+heading)}</strong><dl>${fields.map(([name,value])=>`<div><dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl></div>`;
  }).join('');
  const blocked=Array.isArray(n.blockedDocuments)?n.blockedDocuments.map(d=>`<li>${escapeHtml(d.label || 'Documento')} · ${escapeHtml(d.reason || 'Leitura incompleta')}</li>`).join(''):'';
  return cycles+(counts.length?`<small>${escapeHtml(counts.join(' · '))}</small>`:'')+(blocked?`<details><summary>Arquivos que ficaram de fora</summary><ul>${blocked}</ul></details>`:'');
 }
 const deleting=new Set();
 const discardText='Excluir os arquivos deste envio e o resultado da leitura? Você poderá enviar o mesmo documento novamente. Lançamentos já incluídos na pasta serão mantidos.';
 const owner=()=>typeof Cloud!=='undefined'?Cloud.getSyncState().owner:null;
 const folder=()=>typeof Dashboard!=='undefined'?Dashboard.getImportTargetId():null;
 const messages={login_required:'Entre na sua conta para enviar e recuperar documentos.',folder_not_linked:'Sincronize esta pasta com sua conta antes de enviar documentos.',active_job_limit:'Há muitos documentos guardados. Conclua ou descarte os envios anteriores.',job_not_found:'Este documento expirou ou pertence a outra conta.',job_not_ready:'A leitura ainda não terminou. Aguarde o resultado.',retry_unavailable:'Não foi possível retomar. Envie o documento novamente.',upload_incomplete:'O envio não terminou. Mantenha o app aberto durante o envio.',job_too_large:'O lote ultrapassa 100 MB após a preparação. Divida os arquivos.',invalid_transaction:'Confira os campos destacados antes de incluir.'};
 const readingErrors={
  chave_ia_recusada:'O serviço de IA recusou a chave de acesso do servidor.',
  configuracao_ia:'A chave de acesso da IA não está configurada no servidor.',
  saldo_ia:'O serviço de IA está sem créditos para a leitura.',
  resposta_incompleta:'O serviço de IA devolveu uma leitura incompleta.',
  tempo_ia:'O tempo de leitura foi excedido.',
  page_too_dense:'A página ultrapassa o tamanho permitido para leitura.',
  arquivo_indisponivel:'O arquivo não está disponível para leitura.',
  arquivo_invalido:'O arquivo recebido não corresponde ao envio original.',
  leitura_indisponivel:'O serviço de leitura está indisponível.',
 };
 function message(e){
  if(e?.message==='context_changed')return 'Envio interrompido. Retome na conta e na pasta originais.';
  if(e?.message==='upload_in_progress')return 'Aguarde o envio atual terminar.';
  if(e?.message==='video_mixed')return 'Selecione apenas o vídeo original para retomar o envio.';
  if(e?.message==='video_mismatch')return 'Os trechos não correspondem ao envio inicial. Escolha o vídeo original no mesmo aparelho e navegador.';
  if(e?.message==='video_prepare')return Receipt.prepFailMsg(e.cause);
  if(e?.message==='receipt_daily_limit')return Receipt.dailyLimitMessage(e.retryAfter);
  if(e?.message==='rate_limit')return 'Muitas leituras em sequência. Aguarde e tente novamente.';
  if(Object.hasOwn(readingErrors,e?.message))return readingErrors[e.message];
  return messages[e?.message]||'Não foi possível conectar agora. Seus documentos já enviados continuam guardados; tente novamente.';
 }
 function uploadMessage(e){return message(e)+(e?.receiptJobCreated?' Confira o andamento no sino de notificações antes de reenviar.':' O arquivo não foi enviado para leitura.');}
 async function request(body,context={owner:owner(),folder:folder()}){
  if(!context.owner||owner()!==context.owner)throw Error('login_required');
  const check=()=>{if(owner()!==context.owner||folder()!==context.folder||context.isCurrent?.()===false)throw Error('context_changed');};
  check();
  let token=await Cloud.getToken();if(!token)throw Error('login_required');
  const send=()=>{check();return fetch(URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body),signal:AbortSignal.timeout(body.action==='upload'?65000:30000)});};
  let res=await send();
  if(res.status===401){await Cloud.syncNow();if(owner()!==context.owner)throw Error('login_required');const next=await Cloud.getToken();if(next&&next!==token){token=next;res=await send();}}
  const data=await res.json().catch(()=>({}));
  if(!res.ok){
   const code=res.status===429 && data.error!=='receipt_daily_limit'?'rate_limit':data.error||'service_unavailable';
   throw Object.assign(Error(code),{retryAfter:data.retryAfter});
  }
  check();return data;
 }
 async function pageInfo(part){
  const raw=atob(part.data),bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  const sha256=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
  return {mediaType:part.mediaType,bytes:bytes.length,sha256};
 }
 async function uploadPart(id,index,data,context){
  for(let attempt=1;;attempt++){
   try{return await request({action:'upload',id,index,data},context);}
   catch(e){if(attempt===3||['login_required','context_changed','invalid_page','job_not_found','upload_closed','rate_limit','receipt_daily_limit'].includes(e.message))throw e;}
  }
 }
 // Only the JPEGs expected at these exact positions can finish an interrupted
 // video. Verify all missing parts before sending any, even if decoding changed.
 async function resumeVideo(id,file,context,missing){
  const progress=document.querySelector('#receipt-jobs [data-jobs-progress]');
  const current=()=>context.isCurrent() && folder()===context.folder &&
   (Cloud.getFolderOwner ? Cloud.getFolderOwner() : owner())===context.owner;
  const update=text=>{if(progress&&current()){progress.hidden=false;progress.textContent=text;}};
  const selected=[];
  try{
   update('Preparando vídeo neste aparelho…');
   try{
    for await(const part of Receipt.prepareParts(file,{singlePage:true,isCurrent:current,
     onProgress:n=>update('Preparando vídeo neste aparelho · '+Math.round(n)+'%')})){
     if(!current())throw Error('context_changed');
     const index=part.documentContext.pageStart-1,p=missing.get(index);
     if(!p)continue;
     const info=await pageInfo(part);
     if(p.sha256!==info.sha256||p.media_type!==info.mediaType||p.byte_size!==info.bytes)throw Error('video_mismatch');
     selected.push({index,data:part.data});
    }
   }catch(e){
    if(e.message==='context_changed'||e.message==='video_mismatch')throw e;
    throw Error('video_prepare',{cause:e});
   }
   if(selected.length!==missing.size)throw Error('video_mismatch');
   for(const [i,part] of selected.entries()){
    update('Enviando trechos restantes · '+(i+1)+'/'+selected.length);
    await uploadPart(id,part.index,part.data,context);missing.delete(part.index);
   }
  }finally{if(progress){progress.hidden=true;progress.textContent='';}}
 }
 async function resumeUpload(id,files,context){
  if(uploading)throw Error('upload_in_progress');
  const video=files.some(file=>Receipt.isVideo?.(file));
  if(video&&files.length!==1)throw Error('video_mixed');
  uploading=true;
  try{
   const manifest=await request({action:'upload-manifest',id},context);
   if(manifest.folder!==context.folder)throw Error('context_changed');
   if(manifest.status!=='uploading'){await refresh();return;}
   const missing=new Map(manifest.missing.map(p=>[p.page_index,p]));
   let matched=0;
   if(video)await resumeVideo(id,files[0],context,missing);
   else for(const file of files){
    for await(const part of Receipt.prepareParts(file,{singlePage:true})){
     const info=await pageInfo(part);
     for(const [index,p] of missing){
      if(p.sha256!==info.sha256||p.media_type!==info.mediaType||p.byte_size!==info.bytes)continue;
      await uploadPart(id,index,part.data,context);missing.delete(index);matched++;
     }
     if(!missing.size)break;
    }
    if(!missing.size)break;
   }
   if(!missing.size){await request({action:'submit',id},context);toast('Envio completo. A leitura continuará em segundo plano.');}
   else toast(matched?'As páginas enviadas foram guardadas. Selecione os demais arquivos originais para terminar.':'Os arquivos escolhidos não correspondem às páginas pendentes. Selecione os originais deste envio.');
   await refresh();
  }finally{uploading=false;}
 }
 async function submit(tasks,extraRows,onProgress,options={}){
  if(uploading)throw Error('upload_in_progress');uploading=true;
  const context={owner:owner(),folder:folder(),isCurrent:options.isCurrent},id=crypto.randomUUID();
  let created=false;
  try{
   if(!context.owner||!context.folder)throw Error('login_required');
   const pages=[];
   const documentAuto=!extraRows.length && tasks.length>0 && tasks.every(t=>t.part.mediaType==='application/pdf');
   for(const t of tasks){
    if(context.isCurrent?.()===false)throw Error('context_changed');
    pages.push({...await pageInfo(t.part),label:t.label,documentId:t.documentId,context:{...t.part.documentContext,...(documentAuto?{documentAuto:true,documentCategory:options.category || null}:{}),...(options.photoAuto?{photoAuto:true,photoCategory:options.category || null}:{})}});
   }
   await request({action:'create',id,folder:context.folder,pages,categories:Dashboard.getCats(),cards:CARDS,extraRows},context);
   created=true;
   let status;
   for(let i=0;i<tasks.length;i++){
    onProgress?.(`Enviando com privacidade · ${i+1}/${tasks.length} páginas. Mantenha o app aberto até terminar o envio.`);
    status=(await uploadPart(id,i,tasks[i].part.data,context)).status;
   }
   if(!status||status==='uploading')await request({action:'submit',id},context);
   await refresh();return id;
  }catch(e){e.receiptJobCreated=created;throw e;}finally{uploading=false;}
 }
 function render(jobs,payoutsOnly=false){
  lastJobs=jobs;
  const panel=document.querySelector('#receipt-jobs');if(!panel)return;
  if(panel.open){
   jobs.filter(unread).forEach(j=>seenPhotos.add(j.id));
   try{localStorage.setItem(photoKey(),JSON.stringify([...seenPhotos].slice(-60)));}catch{}
  }
  // Os repasses são avisos de crédito, sem ações de inclusão ou exclusão de documentos.
  const o=owner(),f=folder();
  const payouts=o&&f&&typeof ElevenPayouts!=='undefined'?ElevenPayouts.notices(o,f,panel.open):null;
  const items=payouts?.items||[],newPayouts=payouts?.unread||0;
  const pending=jobs.filter(j=>!finishedJob(j)||unread(j)).length+newPayouts;
  const bell=document.querySelector('#hero-notifications'),badge=document.querySelector('#receipt-notification-count');
  if(badge){badge.textContent=pending>99?'99+':String(pending);badge.classList.toggle('hidden',!pending);}
  const label=pending?`Notificações, ${pending} ${pending===1?'atualização':'atualizações'}`:'Notificações';
  bell?.setAttribute('aria-label',label);
  const announcement=document.querySelector('#receipt-notification-announcement');
  const ready=jobs.filter(needsReview).length;
  const documents=jobs.some(unread)?'Leitura concluída. Veja o resultado no sino.':ready?`${ready} documento(s) disponível(is) para incluir.`:'';
  const notice=[documents,newPayouts===1?'Novo repasse recebido.':newPayouts?`${newPayouts} novos repasses recebidos.`:''].filter(Boolean).join(' ');
  if(announcement&&announcement.textContent!==notice)announcement.textContent=notice;
  const list=panel.querySelector('[data-jobs-list]');
  if(!payoutsOnly)panel.querySelector('[data-jobs-error]').textContent='';
  const currentJobIds=Dashboard.receiptJobIds?.();
  const removed=new Set(jobs.filter(j=>j.document_notice?.undoneAt || (currentJobIds && j.status==='committed' && !j.photo_notice && !j.document_notice?.matchedIds?.length && (!j.document_notice||j.document_notice.included>0) && syncedJobs.has(j.id+':committed') && !currentJobIds.has(j.id))).map(j=>j.id));
  const fingerprint=JSON.stringify([o,f,jobs,[...removed],items]);if(fingerprint===rendered)return;rendered=fingerprint;
  const active=[],attention=[],finished=[];
  for(const job of jobs){
   if(job.status==='error'||job.status==='uploading'||needsReview(job)||(!removed.has(job.id)&&job.document_notice?.coverageIssue))attention.push(job);
   else if(finishedJob(job))finished.push(job);
   else active.push(job);
  }
  function jobSummary(j){
   if(j.status==='error'){
    if(j.document_notice?.coverageIssue&&!j.error)return 'Conciliação incompleta';
    const reason=Object.hasOwn(readingErrors,j.error)?readingErrors[j.error]:'Não foi possível concluir a leitura.';
    return 'Leitura interrompida. '+reason;
   }
   if(removed.has(j.id))return j.document_notice?.undoneAt?'Importação desfeita. Você pode enviar o documento novamente.':'Lançamentos removidos da pasta';
   if(j.status==='uploading')return `Envio incompleto · ${j.uploaded}/${j.total_pages} páginas`;
   if(j.document_notice?.coverageIssue)return 'Conciliação incompleta';
   if(j.document_notice||j.photo_notice){
    const count=j.document_notice?.included??j.photo_notice?.items?.length;
    if(count>0)return count===1?'1 lançamento incluído automaticamente':count+' lançamentos incluídos automaticamente';
    if(j.document_notice?.printedIds?.length)return 'Os movimentos da fatura já estão na pasta';
    if(j.photo_corrected_count)return 'Ajustes incluídos na pasta';
    if(j.photo_notice?.problem)return 'Inclusão automática não concluída';
    return 'Nenhum lançamento novo';
   }
   if(j.status==='ready')return j.document_auto?'Incluindo na pasta…':'Pronto para conferir e incluir';
   if(j.status==='committed')return 'Incluído na pasta';
   return `Leitura ${j.first}/${j.total_pages} · conferência ${j.second}/${j.total_pages}`;
  }
  function jobCard(j,group){
   const summary=jobSummary(j);
   const button=(action,label,style='btn-primary')=>`<button class="btn ${style} btn-sm" data-job="${escapeHtml(j.id)}" data-action="${action}">${label}</button>`;
   let buttons='';
   if(j.status==='uploading')buttons=button('resume',j.uploaded===j.total_pages?'Iniciar leitura':'Retomar envio');
   else if(photoResult(j)&&j.photo_notice.pending.length)buttons=button('open','Corrigir itens (opcional)','btn-ghost');
   else if(needsReview(j))buttons=button('open',j.photo_notice?'Ver leitura':'Conferir e incluir');
   else if(j.status==='error'&&j.retry_count<3)buttons=button('retry','Retomar leitura','btn-ghost');
   const printed=!removed.has(j.id) && j.document_notice?.printedIds?.length ? button('printed','Ver itens da fatura'):'';
   const view=!removed.has(j.id) && (j.document_notice ? j.document_notice.included>0 || j.document_notice.matchedIds?.length : j.photo_notice ? j.photo_notice.items?.length || j.photo_corrected_count : j.status==='committed') ? button('view','Ver lançamentos',printed?'btn-ghost':'btn-primary'):'';
   const discard=['uploading','ready','error','committed'].includes(j.status)?button('discard','Excluir documento','btn-ghost'):'';
   const created=new Date(j.created_at);
   const when=Number.isFinite(created.getTime())?'<time datetime="'+created.toISOString()+'">'+created.toLocaleString('pt-BR',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'})+'</time>':'';
   const stages=group==='active'?'<ol class="doc-stages"><li>Enviado</li><li aria-current="'+(j.status==='ready'?'false':'step')+'">Lendo e conferindo</li><li aria-current="'+(j.status==='ready'?'step':'false')+'">Inclusão</li></ol>':'';
   return `<article class="receipt-job"><div><div class="doc-job-title"><strong>${escapeHtml(j.label||'Documento')}</strong>${when}</div>${stages}<p class="${needsReview(j)?'receipt-ready':''}">${escapeHtml(summary)}</p>${photoDetails(j)}${removed.has(j.id)?'':documentDetails(j.document_notice)}<small>Documento disponível até ${escapeHtml(new Date(j.expires_at).toLocaleDateString('pt-BR'))}.</small></div><div class="receipt-job-actions">${buttons}${printed}${view}${discard}</div></article>`;
  }
  function section(group,title,entries){
   return entries.length?'<section class="doc-group doc-'+group+'"><h3>'+title+' <span>'+entries.length+'</span></h3>'+entries.map(j=>jobCard(j,group)).join('')+'</section>':'';
  }
  const transfers=items.length?'<section class="doc-group doc-finished"><h3>Repasses recebidos</h3>'+items.map(({account,paid,cents})=>{
   const usd=(cents/100).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
   return `<article class="receipt-job"><div class="doc-job-title"><strong>${escapeHtml(account)}</strong><time datetime="${escapeHtml(paid)}">${escapeHtml(fmtDate(paid))}</time></div><p class="receipt-ready">${escapeHtml(usd)} USD</p></article>`;
  }).join('')+'</section>':'';
  list.innerHTML=section('active','Em andamento',active)+section('attention','Precisa de atenção',attention)+transfers+section('finished','Concluídos',finished)||
   `<div class="receipt-notifications-empty"><strong>${!owner()?'Entre na sua conta':!folder()?'Abra uma pasta':'Tudo em dia'}</strong>${!owner()?'Conecte sua conta para acompanhar seus documentos privados.':!folder()?'As notificações dos documentos aparecem na pasta em que você os enviou.':'Quando você enviar um comprovante, o andamento e o resultado aparecerão aqui.'}</div>`;
 }
 function closeNotifications(){const panel=document.querySelector('#receipt-jobs');if(panel?.open)panel.close();}
 function openNotifications(){
  const panel=document.querySelector('#receipt-jobs');if(!panel)return;
  // Limpe a lista anterior antes de marcar resultados como vistos sob outra conta.
  const changed=owner()!==lastOwner||folder()!==lastFolder;
  if(changed)refresh();
  if(!panel.open)panel.showModal();
  render(lastJobs);
  if(!changed)refresh();
 }
 async function refresh(){
  clearTimeout(timer);const o=owner(),f=folder();
  if(o!==lastOwner||f!==lastFolder){version++;lastOwner=o;lastFolder=f;loadSeen();closeNotifications();render([]);}
  const current=version;
  if(!o||!f||document.visibilityState==='hidden')return;
  if(busy){timer=setTimeout(refresh,1500);return;}busy=true;
  try{const data=await request({action:'list',folder:f},{owner:o,folder:f});if(current===version){
    render(data.jobs);
    const saved=data.jobs.filter(j=>j.status==='committed'||j.photo_notice?.items?.length).map(j=>j.id+':'+j.status).filter(key=>!syncedJobs.has(key));
    if(saved.length && Date.now()>=retrySyncAfter && Cloud.getSyncState().autoSync!==false){
     retrySyncAfter=Date.now()+30000;
     const synced=await Cloud.syncNow({fresh:true});
     if(synced!==false && current===version && o===owner() && f===folder()){
      retrySyncAfter=0;saved.forEach(key=>syncedJobs.add(key));Dashboard.refreshFromStore?.({force:true});render(data.jobs);
     }
    }
   }}
  catch(e){if(current===version&&e.message!=='context_changed'){const el=document.querySelector('#receipt-jobs [data-jobs-error]');if(el)el.textContent=message(e);}}
  finally{busy=false;if(current===version&&document.visibilityState!=='hidden')timer=setTimeout(refresh,7000);}
 }
 async function commit(id,transactions){return request({action:'commit',id,transactions});}
 async function discard(id,context={owner:owner(),folder:folder()}){
  const key=context.owner+':'+id;if(deleting.has(key))throw Error('delete_in_progress');
  deleting.add(key);
  try{
   const result=await request({action:'discard',id},context);if(result.discarded!==true)throw Error('service_unavailable');
   // Invalidate any list response started before deletion so it cannot restore
   // the removed notification while a subsequent refresh is in flight.
   version++;render(lastJobs.filter(j=>j.id!==id));refresh();return result;
  }finally{deleting.delete(key);}
 }
 document.addEventListener('DOMContentLoaded',()=>{
  const resumeFiles=document.querySelector('#receipt-resume-files');
  resumeFiles?.addEventListener('cancel',()=>{resumeTarget=null;});
  resumeFiles?.addEventListener('change',async()=>{
   const files=Array.from(resumeFiles.files||[]),target=resumeTarget;
   resumeTarget=null;resumeFiles.value='';
   if(!files.length||!target||!target.context.isCurrent())return;
   try{await resumeUpload(target.id,files,target.context);}
   catch(err){if(target.context.isCurrent())toast(message(err));}
  });
  document.querySelector('#hero-notifications')?.addEventListener('click',openNotifications);
  document.querySelector('#receipt-notifications-close')?.addEventListener('click',closeNotifications);
  document.querySelector('#receipt-jobs')?.addEventListener('click',e=>{if(e.target===e.currentTarget){const r=e.currentTarget.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeNotifications();}});
  document.querySelector('#receipt-jobs')?.addEventListener('click',async e=>{
   const button=e.target.closest('button[data-job]');if(!button)return;button.disabled=true;
   const action=button.dataset.action,id=button.dataset.job;
   try{
    if(action==='open'){
     const before={owner:owner(),folder:folder()};
     await Cloud.syncNow({fresh:true});
     const data=await request({action:'get',id},before);
     if(data.job.status!=='ready'||data.job.document_auto){await refresh();return;}
     closeNotifications();
     const video=data.pages?.[0]?.label?.startsWith('Vídeo · ');
     const title=photoResult(data.job)?(video?'Correção opcional do vídeo':'Correção opcional da foto'):'Conferir documentos e lançamentos';
     Batch.open({title,hideSources:true,backgroundJob:data});
    }
    else if(action==='view'||action==='printed'){
     const n=lastJobs.find(j=>j.id===id)?.document_notice;
     const matchedIds=n?.matchedIds || [], printedIds=action==='printed'?(n?.printedIds || []):null;
     const ids=new Set(printedIds || matchedIds);
     const before={owner:owner(),folder:folder()};
     const synced=await Cloud.syncNow({fresh:true});
     if(before.owner!==owner()||before.folder!==folder())return;
     if(!synced && !Dashboard.existingTransactions().some(t=>ids.has(t.id) || (!printedIds && String(t.id).startsWith('receipt_'+id+'_')))){toast('A pasta ainda não terminou de sincronizar. Tente Ver lançamentos novamente quando a conexão voltar.');return;}
     closeNotifications();Dashboard.showReceiptTransactions(id,[],{matchedIds,printedIds});
     if(!synced)toast('Exibindo os lançamentos deste documento já disponíveis neste aparelho.');
    }
    else if(action==='discard'){
     const context={owner:owner(),folder:folder()};closeNotifications();
     askConfirm('Excluir documento?',discardText,async()=>{
      try{await discard(id,context);toast('Documento excluído. Você já pode enviá-lo novamente.');}
      catch(err){toast(message(err));}
     });
    }
    else if(action==='resume'){
     const context={owner:owner(),folder:folder()},job=lastJobs.find(j=>j.id===id);
     if(job && job.uploaded===job.total_pages)await resumeUpload(id,[],context);
     else if(job && resumeFiles){
      const panel=document.querySelector('#receipt-jobs'),wasOpen=panel?.open,selected=version;
      context.isCurrent=()=>version===selected&&(!wasOpen||panel.open);
      resumeTarget={id,context};resumeFiles.value='';resumeFiles.click();
     }
    }
    else if(action==='retry'){await request({action,id});await refresh();}
   }catch(err){toast(message(err));}finally{button.disabled=false;}
  });
  refresh();
 });
 document.addEventListener('visibilitychange',refresh);
 document.addEventListener('fyg:payouts',()=>{
  if(owner()!==lastOwner||folder()!==lastFolder)refresh();
  else render(lastJobs,true);
 });
 document.addEventListener('fyg:cloudstate',()=>{if(owner()!==lastOwner||folder()!==lastFolder)refresh();});
 window.addEventListener('focus',refresh);window.addEventListener('online',refresh);
 return {submit,refresh,commit,discard,discardText,message,uploadMessage};
})();
