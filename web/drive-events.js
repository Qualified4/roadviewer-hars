'use strict';
// Decorative marks leave the range input, FCW and bookmarks in charge of hit testing.
driveEvents=(()=>{
 const names={signal:'신호 정차',brake:'급감속',section:'구간단속',tunnel:'터널',takeover:'개입'};
 const explanation='자동 주행이 신호로 멈춘 구간';
 const track=document.createElement('div'),panel=document.createElement('details'),tip=document.createElement('div');
 track.id='driveMarkers';track.setAttribute('aria-hidden','true');
 $('seek').before(track);
 panel.className='drive-events';panel.innerHTML='<summary>자동 이벤트</summary><div></div>';
 $('bookmarkView').prepend(panel);
 tip.className='drive-tip';tip.hidden=true;
 tip.innerHTML='<button type="button" aria-label="이전 이벤트">‹</button><span></span><button type="button" aria-label="다음 이벤트">›</button>';
 track.parentElement.append(tip);
 let items=[],markers=[],timer,origin,loaded=false;
 const label=e=>names[e.k]+' · '+clock(e.a)+(e.b-e.a>0.1?'–'+clock(e.b):'');
 function show(e){
  if(document.body.classList.contains('transport-mini'))return;
  tip.querySelector('span').textContent=label(e)+(e.k==='signal'?' · '+explanation:'');
  tip.hidden=false;clearTimeout(timer);timer=setTimeout(()=>tip.hidden=true,3000);
 }
 function jump(e){
  if(!e||!data||loading)return;
  setTime(e.a);last=performance.now();show(e);
 }
 function stepEvent(direction){
  jump(direction>0?items.find(e=>e.a>t+.5):items.findLast(e=>e.a<t-.5));
 }
 tip.firstChild.onclick=()=>stepEvent(-1);tip.lastChild.onclick=()=>stepEvent(1);
 tip.addEventListener('pointerdown',()=>clearTimeout(timer));
 function draw(){
  const legend=document.querySelector('.timeline-legend'),duration=data.duration;
  markers=items.filter(e=>e.k!=='takeover');
  if(!markers.length||!(duration>0))return;
  for(const e of markers){
   const mark=document.createElement('span');
   mark.dataset.event=e.k;
   mark.style.left=e.a/duration*100+'%';
   if(e.k!=='brake')mark.style.width=(Math.min(e.b,duration)-e.a)/duration*100+'%';
   track.append(mark);
  }
  for(const k of ['signal','tunnel','section','brake']){
   if(!markers.some(e=>e.k===k))continue;
   const key=document.createElement('span');key.dataset.event=k;key.textContent=names[k];legend.append(key);
  }
 }
 function hit(point){
  if(!markers.length)return;
  const r=track.getBoundingClientRect(),turned=stageTurned(),at=turned?point.clientY-r.top:point.clientX-r.left;
  const scale=(turned?r.height:r.width)/data.duration;
  let distance=14,found;
  for(const e of markers){
   const delta=Math.abs(e.a*scale-at);
   if(delta<=distance){found=e;distance=delta}
  }
  return found;
 }
 $('seek').addEventListener('pointermove',e=>{
  if(e.pointerType!=='mouse'||e.buttons)return;
  const item=hit(e);if(item)show(item);else tip.hidden=true;
 });
 function start(p){origin=[p.clientX,p.clientY]}
 function move(p){if(origin&&Math.hypot(p.clientX-origin[0],p.clientY-origin[1])>=6)origin=null}
 function finish(p){move(p);if(origin)jump(hit(p));origin=null}
 async function load(){
  // Either the replay or the summary can arrive first. Older recordings need no detail request.
  if(!data||driveEventCounts===undefined||loaded)return;
  const list=panel.lastChild,id=location.pathname.split('/').filter(Boolean).at(-1);
  if(!driveEventCounts){list.textContent='아직 분석하지 않은 구간';return}
  loaded=true;
  list.textContent='이벤트 불러오는 중…';
  try{
   const response=await fetch('../../api/logs/'+encodeURIComponent(id),{cache:'no-store'});
   if(!response.ok)throw Error();
   const events=(await response.json()).drive_events;
   items=(events?.items||[]).filter(e=>Object.hasOwn(names,e.k)&&Number.isFinite(e.a)&&Number.isFinite(e.b)&&e.a<=data.duration);
   list.replaceChildren();draw();
   for(const e of items){
    const button=document.createElement('button');button.type='button';button.textContent=label(e);
    if(e.k==='signal')button.title=explanation;
    button.onclick=()=>jump(e);list.append(button);
   }
   const missing=Object.keys(names).filter(k=>!events?.known?.includes(k)).map(k=>names[k]);
   if(!events)list.textContent='아직 분석하지 않은 구간';
   else if(missing.length)list.append(missing.join(' · ')+' 데이터 갱신 필요');
   else if(!items.length)list.textContent='감지된 이벤트가 없습니다.';
  }catch{loaded=false;list.textContent='이벤트를 불러오지 못했습니다.'}
 }
 if(data)load();
 return {start,move,finish,stepEvent,load};
})();
