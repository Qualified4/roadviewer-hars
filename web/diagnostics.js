// openpilot diagnostics (crash/exception logs) and params snapshot diff views inside #deviceSettings.
(()=>{
 const subNav=$('deviceSubNav');
 if(!subNav)return;
 const subButtons=[...subNav.querySelectorAll('[data-device-view]')];
 const subPanels=[...document.querySelectorAll('[data-device-panel]')];
 const KIND_LABELS={
  process_crash:'크래시',
  exception:'예외',
  can_error:'CAN',
  spi_error:'SPI',
  egpu_error:'eGPU',
  log:'로그',
  tmux_send:'수동',
 };
 const TRIGGER_LABELS={
  onroad_60s:'주행 60초',
  boot:'부팅',
  manual:'수동',
 };

 let currentView='list';
 let diagKind='';
 let diagDevice='';
 let diagEvents=[];
 let selectedEventId=null;
 let selectedEventRecord=null;
 let snapDevice='';
 let snapshots=[];
 let selectedSnapId=null;
 let selectedSnapRecord=null;
 let selectedSnapDiff=null;
 let snapMode='diff';

 function parseSubViewFromHash(hash){
  if(hash==='#diagnostics'||hash==='#devices/diagnostics')return 'diagnostics';
  if(hash==='#snapshots'||hash==='#devices/snapshots')return 'snapshots';
  return 'list';
 }

 function setDeviceView(view,{hash=true}={}){
  if(!['list','diagnostics','snapshots'].includes(view))view='list';
  currentView=view;
  for(const btn of subButtons){
   btn.setAttribute('aria-pressed',String(btn.dataset.deviceView===view));
  }
  for(const panel of subPanels){
   panel.hidden=panel.dataset.devicePanel!==view;
  }
  if(hash&&!deviceDetails.hidden){
   const nextHash=view==='list'?'#devices':`#devices/${view}`;
   if(window.location.hash!==nextHash){
    const url=new URL(window.location.href);url.hash=nextHash;
    history.replaceState(history.state,'',url);
   }
  }
  window.rvSyncDevicePolling?.();
  if(!deviceDetails.hidden){
   if(view==='diagnostics')void loadDiagEvents();
   if(view==='snapshots')void loadSnapshots();
  }
 }

 window.rvDeviceView=()=>currentView;
 window.rvSyncDeviceHash=()=>{
  const v=parseSubViewFromHash(window.location.hash);
  if(v!==currentView)setDeviceView(v,{hash:false});
 };

 for(const btn of subButtons){
  btn.addEventListener('click',()=>setDeviceView(btn.dataset.deviceView));
 }
 deviceDetails.addEventListener('toggle',()=>{
  if(!deviceDetails.hidden){
   if(currentView==='diagnostics')void loadDiagEvents();
   if(currentView==='snapshots')void loadSnapshots();
  }
 });

 function formatTs(sec){
  if(!Number.isFinite(sec)||sec<=0)return '—';
  return new Date(sec*1000).toLocaleString('ko-KR',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
 }

 function formatValue(v){
  if(v===null||v===undefined)return 'null';
  if(typeof v==='string')return v;
  try{return JSON.stringify(v)}catch{return String(v)}
 }

 function downloadText(filename,text,mime='text/plain;charset=utf-8'){
  const blob=new Blob([text],{type:mime});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download=filename;
  document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
 }

 async function copyWithFeedback(button,text){
  const orig=button.textContent;
  try{
   await navigator.clipboard.writeText(text);
   button.textContent='복사됨';
   setTimeout(()=>{button.textContent=orig},1500);
  }catch{
   button.textContent='복사 실패';
   setTimeout(()=>{button.textContent=orig},1500);
  }
 }

 function populateDeviceFilter(selectEl,items,currentVal){
  const seen=new Map();
  for(const d of (window.rvLastDevices||[])){
   if(d.device_id)seen.set(d.device_id,d.name||d.device_id);
  }
  for(const item of items){
   if(item.device_id&&!seen.has(item.device_id))seen.set(item.device_id,item.device_name||item.device_id);
  }
  if(seen.size<2){
   selectEl.hidden=true;
   return;
  }
  selectEl.hidden=false;
  const opts=[new Option('모든 장치','')];
  for(const [id,name] of seen)opts.push(new Option(name,id));
  selectEl.replaceChildren(...opts);
  selectEl.value=seen.has(currentVal)?currentVal:'';
 }

 // --- Diagnostics / Crash tab ---
 const kindButtons=[...$('diagKindFilters').querySelectorAll('.diag-chip')];
 for(const btn of kindButtons){
  btn.addEventListener('click',()=>{
   diagKind=btn.dataset.kind||'';
   for(const b of kindButtons)b.setAttribute('aria-pressed',String(b===btn));
   void loadDiagEvents();
  });
 }
 $('diagDeviceFilter').addEventListener('change',e=>{
  diagDevice=e.target.value;
  void loadDiagEvents();
 });
 $('diagRefresh').addEventListener('click',()=>void loadDiagEvents());

 async function loadDiagEvents(){
  $('diagStatus').textContent='진단 로그를 불러오는 중…';
  try{
   const params=new URLSearchParams({limit:'100'});
   if(diagKind)params.set('kind',diagKind);
   if(diagDevice)params.set('device_id',diagDevice);
   const data=await api(`api/diagnostics/events?${params.toString()}`);
   diagEvents=Array.isArray(data.events)?data.events:[];
   populateDeviceFilter($('diagDeviceFilter'),diagEvents,diagDevice);
   $('diagStatus').textContent=diagEvents.length?`총 ${diagEvents.length}건의 진단 로그`:'수신된 진단·크래시 로그가 없습니다.';
   renderDiagList();
   if(selectedEventId&&diagEvents.some(e=>e.id===selectedEventId)){
    void openDiagEvent(selectedEventId);
   }else if(diagEvents.length){
    void openDiagEvent(diagEvents[0].id);
   }else{
    selectedEventId=null;selectedEventRecord=null;
    $('diagEventDetail').hidden=true;
   }
  }catch(e){
   $('diagStatus').textContent=e.message||'진단 로그를 불러오지 못했습니다.';
  }
 }

 function eventSummaryTitle(ev){
  if(ev.kind==='process_crash'){
   const sig=ev.signal?` · ${ev.signal}`:'';
   const code=ev.exit_code!==null&&ev.exit_code!==undefined?` (${ev.exit_code})`:'';
   return `${ev.process_name||'알 수 없는 프로세스'}${code}${sig}`;
  }
  return ev.message||`${KIND_LABELS[ev.kind]||ev.kind} 이벤트`;
 }

 function renderDiagList(){
  const list=$('diagEventList');
  if(!diagEvents.length){
   const empty=document.createElement('p');empty.className='diag-empty';
   empty.textContent='표시할 로그가 없습니다.';
   list.replaceChildren(empty);
   return;
  }
  list.replaceChildren(...diagEvents.map(ev=>{
   const item=document.createElement('button');
   item.type='button';
   item.className='diag-item'+(ev.id===selectedEventId?' is-selected':'');
   item.dataset.id=ev.id;
   const top=document.createElement('div');top.className='diag-item-top';
   const badge=document.createElement('span');
   badge.className=`diag-badge kind-${ev.kind}`;
   badge.textContent=KIND_LABELS[ev.kind]||ev.kind;
   const time=document.createElement('span');time.className='diag-item-time';
   time.textContent=formatTs(ev.ts||ev.received_at);
   top.append(badge,time);
   const title=document.createElement('strong');title.className='diag-item-title';
   title.textContent=eventSummaryTitle(ev);
   const meta=document.createElement('span');meta.className='diag-item-meta';
   const ver=[ev.branch,ev.commit?ev.commit.slice(0,7):''].filter(Boolean).join(' @ ');
   meta.textContent=[ev.device_name||ev.device_id,ev.car_name,ver].filter(Boolean).join(' · ');
   item.append(top,title,meta);
   item.addEventListener('click',()=>void openDiagEvent(ev.id));
   return item;
  }));
 }

 function renderHighlightedLog(text,query){
  const pre=$('diagLogPre');
  const q=query.trim();
  if(!q){
   pre.textContent=text;
   $('diagMatchCount').textContent='';
   return;
  }
  const lower=text.toLowerCase(),ql=q.toLowerCase();
  const frag=document.createDocumentFragment();
  let pos=0,count=0,idx;
  while((idx=lower.indexOf(ql,pos))!==-1){
   if(idx>pos)frag.append(text.slice(pos,idx));
   const mark=document.createElement('mark');
   mark.textContent=text.slice(idx,idx+q.length);
   frag.append(mark);
   pos=idx+q.length;count++;
  }
  if(pos<text.length)frag.append(text.slice(pos));
  pre.replaceChildren(frag);
  $('diagMatchCount').textContent=count?`${count}건 일치`:'일치 없음';
 }

 async function openDiagEvent(id){
  selectedEventId=id;
  for(const el of $('diagEventList').querySelectorAll('.diag-item')){
   el.classList.toggle('is-selected',el.dataset.id===id);
  }
  $('diagEventDetail').hidden=false;
  $('diagDetailTitle').textContent='불러오는 중…';
  $('diagDetailMeta').textContent='';
  $('diagLogPre').textContent='';
  try{
   const rec=await api(`api/diagnostics/events/${encodeURIComponent(id)}`);
   selectedEventRecord=rec;
   $('diagDetailTitle').textContent=eventSummaryTitle(rec);
   const ver=[rec.branch,rec.commit?rec.commit.slice(0,7):''].filter(Boolean).join(' @ ');
   const parts=[KIND_LABELS[rec.kind]||rec.kind,rec.device_name||rec.device_id,rec.car_name,ver,formatTs(rec.ts||rec.received_at)];
   if(rec.pid!==null&&rec.pid!==undefined)parts.push(`PID ${rec.pid}`);
   $('diagDetailMeta').textContent=parts.filter(Boolean).join(' · ');
   const rawLog=rec.tmux??rec.tmux_log??'';
   renderHighlightedLog(rawLog,$('diagSearch').value);
  }catch(e){
   $('diagDetailTitle').textContent='로그를 불러오지 못했습니다.';
   $('diagLogPre').textContent=e.message||'';
  }
 }

 $('diagSearch').addEventListener('input',()=>{
  const rawLog=selectedEventRecord?.tmux??selectedEventRecord?.tmux_log??'';
  renderHighlightedLog(rawLog,$('diagSearch').value);
 });
 $('diagWrap').addEventListener('change',e=>{
  $('diagLogPre').classList.toggle('is-wrapped',e.target.checked);
 });
 $('diagCopy').addEventListener('click',()=>{
  const rawLog=selectedEventRecord?.tmux??selectedEventRecord?.tmux_log??'';
  void copyWithFeedback($('diagCopy'),rawLog);
 });
 $('diagDownload').addEventListener('click',()=>{
  if(!selectedEventRecord)return;
  const rawLog=selectedEventRecord.tmux??selectedEventRecord.tmux_log??'';
  const name=`${selectedEventRecord.kind}-${selectedEventRecord.id.slice(0,8)}.log`;
  downloadText(name,rawLog);
 });
 $('diagDelete').addEventListener('click',async()=>{
  if(!selectedEventId)return;
  if(!confirm('이 진단 로그를 삭제할까요?'))return;
  const btn=$('diagDelete');btn.disabled=true;
  try{
   await settingsRequest(`api/diagnostics/events/${encodeURIComponent(selectedEventId)}`,null,'DELETE');
   selectedEventId=null;selectedEventRecord=null;
   await loadDiagEvents();
  }catch(e){
   $('diagStatus').textContent=e.message||'삭제에 실패했습니다.';
  }finally{btn.disabled=false}
 });

 // --- Settings Snapshots tab ---
 const snapModeButtons=[...$('snapModeSwitch').querySelectorAll('[data-snap-mode]')];
 for(const btn of snapModeButtons){
  btn.addEventListener('click',()=>setSnapMode(btn.dataset.snapMode));
 }
 function setSnapMode(mode){
  snapMode=mode;
  for(const b of snapModeButtons)b.setAttribute('aria-pressed',String(b.dataset.snapMode===mode));
  $('snapDiffView').hidden=mode!=='diff';
  $('snapFullView').hidden=mode!=='full';
  $('snapTmuxView').hidden=mode!=='tmux';
 }

 $('snapDeviceFilter').addEventListener('change',e=>{
  snapDevice=e.target.value;
  void loadSnapshots();
 });
 $('snapRefresh').addEventListener('click',()=>void loadSnapshots());

 async function loadSnapshots(){
  $('snapStatus').textContent='설정 스냅샷을 불러오는 중…';
  try{
   const params=new URLSearchParams({limit:'100'});
   if(snapDevice)params.set('device_id',snapDevice);
   const data=await api(`api/diagnostics/snapshots?${params.toString()}`);
   snapshots=Array.isArray(data.snapshots)?data.snapshots:[];
   populateDeviceFilter($('snapDeviceFilter'),snapshots,snapDevice);
   $('snapStatus').textContent=snapshots.length?`총 ${snapshots.length}개의 스냅샷`:'수신된 설정 스냅샷이 없습니다.';
   renderSnapList();
   if(selectedSnapId&&snapshots.some(s=>s.id===selectedSnapId)){
    void openSnapshot(selectedSnapId);
   }else if(snapshots.length){
    void openSnapshot(snapshots[0].id);
   }else{
    selectedSnapId=null;selectedSnapRecord=null;selectedSnapDiff=null;
    $('snapDetail').hidden=true;
   }
  }catch(e){
   $('snapStatus').textContent=e.message||'스냅샷을 불러오지 못했습니다.';
  }
 }

 function renderSnapList(){
  const list=$('snapList');
  if(!snapshots.length){
   const empty=document.createElement('p');empty.className='diag-empty';
   empty.textContent='표시할 스냅샷이 없습니다.';
   list.replaceChildren(empty);
   return;
  }
  list.replaceChildren(...snapshots.map(s=>{
   const item=document.createElement('button');
   item.type='button';
   item.className='diag-item'+(s.id===selectedSnapId?' is-selected':'');
   item.dataset.id=s.id;
   const top=document.createElement('div');top.className='diag-item-top';
   const badge=document.createElement('span');
   if(s.changed_keys_count===null||s.changed_keys_count===undefined){
    badge.className='diag-badge snap-initial';badge.textContent='최초';
   }else if(s.changed_keys_count>0){
    badge.className='diag-badge snap-changed';badge.textContent=`변경 ${s.changed_keys_count}개`;
   }else{
    badge.className='diag-badge snap-same';badge.textContent='변경 없음';
   }
   const time=document.createElement('span');time.className='diag-item-time';
   time.textContent=formatTs(s.ts||s.received_at);
   top.append(badge,time);
   const title=document.createElement('strong');title.className='diag-item-title';
   title.textContent=`${TRIGGER_LABELS[s.trigger]||s.trigger} · ${s.device_name||s.device_id}`;
   const meta=document.createElement('span');meta.className='diag-item-meta';
   const ver=[s.branch,s.commit?s.commit.slice(0,7):''].filter(Boolean).join(' @ ');
   meta.textContent=[s.car_name,ver].filter(Boolean).join(' · ');
   item.append(top,title,meta);
   item.addEventListener('click',()=>void openSnapshot(s.id));
   return item;
  }));
 }

 function renderSnapDiff(diff){
  const host=$('snapDiffView');
  if(!diff){host.replaceChildren();return}
  const added=diff.added||[],removed=diff.removed||[],changed=diff.changed||[];
  const total=added.length+removed.length+changed.length;
  if(!diff.base_snapshot_id){
   $('snapDiffSummary').textContent=`최초 스냅샷 · 총 ${added.length}개 설정`;
   const note=document.createElement('p');note.className='diag-empty';
   note.textContent='비교할 직전 스냅샷이 없는 최초 스냅샷입니다. ‘전체 설정’ 탭에서 모든 값을 확인할 수 있습니다.';
   host.replaceChildren(note);
   return;
  }
  $('snapDiffSummary').textContent=total?`변경 ${changed.length} · 추가 ${added.length} · 삭제 ${removed.length} · 유지 ${diff.unchanged_count||0}`:`변경 없음 (유지 ${diff.unchanged_count||0}개)`;
  if(!total){
   const note=document.createElement('p');note.className='diag-empty';
   note.textContent='직전 스냅샷과 동일한 설정입니다.';
   host.replaceChildren(note);
   return;
  }
  const wrap=document.createElement('div');wrap.className='snap-table-wrap';
  const table=document.createElement('table');table.className='snapshot-diff-table';
  const thead=document.createElement('thead');
  thead.innerHTML='<tr><th>구분</th><th>설정 키</th><th>이전 값</th><th>현재 값</th></tr>';
  const tbody=document.createElement('tbody');
  const addRow=(kindClass,label,key,oldVal,newVal)=>{
   const tr=document.createElement('tr');tr.className=kindClass;
   const tdKind=document.createElement('td');const pill=document.createElement('span');pill.className='diff-pill '+kindClass;pill.textContent=label;tdKind.append(pill);
   const tdKey=document.createElement('td');tdKey.className='diff-key';tdKey.textContent=key;
   const tdOld=document.createElement('td');tdOld.className='diff-val';tdOld.textContent=oldVal;
   const tdNew=document.createElement('td');tdNew.className='diff-val';tdNew.textContent=newVal;
   tr.append(tdKind,tdKey,tdOld,tdNew);tbody.append(tr);
  };
  for(const c of changed)addRow('is-changed','변경',c.key,formatValue(c.old_value),formatValue(c.new_value));
  for(const a of added)addRow('is-added','추가',a.key,'—',formatValue(a.value));
  for(const r of removed)addRow('is-removed','삭제',r.key,formatValue(r.old_value),'—');
  table.append(thead,tbody);wrap.append(table);host.replaceChildren(wrap);
 }

 function renderSnapFullTable(values,query){
  const host=$('snapFullTable');
  const entries=Object.entries(values||{});
  const q=query.trim().toLowerCase();
  const filtered=q?entries.filter(([k,v])=>k.toLowerCase().includes(q)||formatValue(v).toLowerCase().includes(q)):entries;
  $('snapParamCount').textContent=`${filtered.length} / ${entries.length}개`;
  if(!filtered.length){
   const empty=document.createElement('p');empty.className='diag-empty';empty.textContent='일치하는 설정이 없습니다.';
   host.replaceChildren(empty);return;
  }
  const table=document.createElement('table');table.className='snapshot-diff-table';
  const thead=document.createElement('thead');
  thead.innerHTML='<tr><th>설정 키</th><th>값</th></tr>';
  const tbody=document.createElement('tbody');
  for(const [k,v] of filtered){
   const tr=document.createElement('tr');
   const tdKey=document.createElement('td');tdKey.className='diff-key';tdKey.textContent=k;
   const tdVal=document.createElement('td');tdVal.className='diff-val';tdVal.textContent=formatValue(v);
   tr.append(tdKey,tdVal);tbody.append(tr);
  }
  table.append(thead,tbody);host.replaceChildren(table);
 }

 async function openSnapshot(id){
  selectedSnapId=id;
  for(const el of $('snapList').querySelectorAll('.diag-item')){
   el.classList.toggle('is-selected',el.dataset.id===id);
  }
  $('snapDetail').hidden=false;
  $('snapDetailTitle').textContent='불러오는 중…';
  $('snapDetailMeta').textContent='';
  try{
   const [rec,diff]=await Promise.all([
    api(`api/diagnostics/snapshots/${encodeURIComponent(id)}`),
    api(`api/diagnostics/snapshots/${encodeURIComponent(id)}/diff`),
   ]);
   selectedSnapRecord=rec;selectedSnapDiff=diff;
   $('snapDetailTitle').textContent=`${TRIGGER_LABELS[rec.trigger]||rec.trigger} · ${formatTs(rec.ts||rec.received_at)}`;
   const ver=[rec.branch,rec.commit?rec.commit.slice(0,7):''].filter(Boolean).join(' @ ');
   $('snapDetailMeta').textContent=[rec.device_name||rec.device_id,rec.car_name,ver].filter(Boolean).join(' · ');
   const tmuxBtn=$('snapModeSwitch').querySelector('[data-snap-mode=tmux]');
   const hasTmux=typeof rec.tmux_log==='string'&&rec.tmux_log.length>0;
   tmuxBtn.disabled=!hasTmux;
   if(!hasTmux&&snapMode==='tmux')setSnapMode('diff');
   renderSnapDiff(diff);
   renderSnapFullTable(rec.toggle_values,$('snapParamFilter').value);
   $('snapTmuxPre').textContent=rec.tmux_log||'동봉된 tmux 로그가 없습니다.';
  }catch(e){
   $('snapDetailTitle').textContent='스냅샷을 불러오지 못했습니다.';
   $('snapDiffView').textContent=e.message||'';
  }
 }

 $('snapParamFilter').addEventListener('input',()=>{
  renderSnapFullTable(selectedSnapRecord?.toggle_values,$('snapParamFilter').value);
 });
 $('snapCopy').addEventListener('click',()=>{
  if(!selectedSnapRecord)return;
  void copyWithFeedback($('snapCopy'),JSON.stringify(selectedSnapRecord.toggle_values||{},null,2));
 });
 $('snapDownload').addEventListener('click',()=>{
  if(!selectedSnapRecord)return;
  const name=`snapshot-${selectedSnapRecord.id.slice(0,8)}.json`;
  downloadText(name,JSON.stringify(selectedSnapRecord.toggle_values||{},null,2),'application/json;charset=utf-8');
 });
 $('snapDelete').addEventListener('click',async()=>{
  if(!selectedSnapId)return;
  if(!confirm('이 설정 스냅샷을 삭제할까요?'))return;
  const btn=$('snapDelete');btn.disabled=true;
  try{
   await settingsRequest(`api/diagnostics/snapshots/${encodeURIComponent(selectedSnapId)}`,null,'DELETE');
   selectedSnapId=null;selectedSnapRecord=null;selectedSnapDiff=null;
   await loadSnapshots();
  }catch(e){
   $('snapStatus').textContent=e.message||'삭제에 실패했습니다.';
  }finally{btn.disabled=false}
 });

 // Initialize sub-view from current hash on page mount.
 setDeviceView(parseSubViewFromHash(window.location.hash),{hash:false});
})();
