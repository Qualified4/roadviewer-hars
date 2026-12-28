// GPS track data and inline SVGs for list cards. Interactive maps mount on first use.
const trackSessionCache=globalThis.__rvTrackSessionCache??={tracksTag:null,tracksText:null,tracks:null,tracksSignature:null,logTracks:new Map(),maxLogTracks:30};
function retryTask(run,limit=Infinity){
  let timer=0,attempts=0;
  const cancel=()=>{clearTimeout(timer);timer=0};
  return {
   get pending(){return !!timer},
   cancel,
   reset(){cancel();attempts=0},
   schedule(){if(!timer&&attempts<limit)timer=setTimeout(()=>{timer=0;run()},Math.min(30000,1000*2**Math.min(5,attempts++)))},
  };
 }
const trackSignal=signal=>signal?AbortSignal.any([signal,AbortSignal.timeout(35000)]):AbortSignal.timeout(35000);

function createMapPreviews({logGroups,openMap,isMap,visibleGroups,ensureCard}){
 const sessionCache=trackSessionCache,switcher=document.getElementById('logView');
 let tracks=sessionCache.tracks,trackTag=sessionCache.tracksTag,trackText=sessionCache.tracksText,trackSignature=sessionCache.tracksSignature,trackRequest=null,changed=null;
 const routeOf=new Map();
 if(tracks)for(const route of tracks)for(const id of route.ids)routeOf.set(id,route);
 // A route's shape as an SVG fitted to w×h (latitude-scaled, aspect kept, pad: the margin's share of each side): a soft
 // halo under a line that fades from the start colour to the accent, a hollow start dot and a filled end dot with a
 // halo; grid adds faint map lines behind it. The colours are theme tokens (library.css --route-*).
 let shapeId=0;
 function shapeSvg(coords,w,h,{grid=false,pad=.18,stroke=2.6}={}){
  const mid=coords.reduce((s,c)=>s+c[0],0)/coords.length,k=Math.cos(mid*Math.PI/180);
  const xs=coords.map(c=>c[1]*k),ys=coords.map(c=>-c[0]),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
  const iw=w*(1-2*pad),ih=h*(1-2*pad),scale=Math.min(iw/Math.max(maxX-minX,1e-9),ih/Math.max(maxY-minY,1e-9)),ox=(w-(maxX-minX)*scale)/2,oy=(h-(maxY-minY)*scale)/2;
  const pts=xs.map((x,i)=>[+((x-minX)*scale+ox).toFixed(1),+((ys[i]-minY)*scale+oy).toFixed(1)]),d=pts.map(p=>p.join(',')).join(' ');
  const [a,b]=[pts[0],pts.at(-1)],id='rvShape'+(++shapeId);let lines='';
  if(grid){for(let i=1;i<4;i++)lines+=`<line x1="${(w*i/4).toFixed(1)}" y1="0" x2="${(w*i/4).toFixed(1)}" y2="${h}"/>`;for(let i=1;i<3;i++)lines+=`<line x1="0" y1="${(h*i/3).toFixed(1)}" x2="${w}" y2="${(h*i/3).toFixed(1)}"/>`;lines=`<g class="shape-grid">${lines}</g>`}
  return `<svg class="route-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true" focusable="false"><defs><linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${a[0]}" y1="${a[1]}" x2="${b[0]===a[0]&&b[1]===a[1]?b[0]+.1:b[0]}" y2="${b[1]}"><stop offset="0" class="shape-from"/><stop offset="1" class="shape-to"/></linearGradient></defs>${lines}`+
   `<polyline class="shape-halo" points="${d}" stroke-width="${stroke+4}"/><polyline class="shape-line" points="${d}" stroke="url(#${id})" stroke-width="${stroke}"/>`+
   `<circle class="shape-start" cx="${a[0]}" cy="${a[1]}" r="${(stroke*.95).toFixed(2)}" stroke-width="${(stroke*.6).toFixed(2)}"/><circle class="shape-end-halo" cx="${b[0]}" cy="${b[1]}" r="${(stroke*2.2).toFixed(2)}"/><circle class="shape-end" cx="${b[0]}" cy="${b[1]}" r="${(stroke*1.15).toFixed(2)}"/></svg>`;
 }

  const groupRoute=group=>{for(const log of group.logs){const route=routeOf.get(log.id);if(route)return route}return null};
  const groupCanMap=group=>!!(groupRoute(group)||group.logs.some(log=>log.has_track));
  const PRIORITY_TRACK_DRIVES=12;
  let wantedTracks=null,wantedIds=[],partialList=false,priority=null;
  const tracksPending=()=>partialList||wantedTracks!==null&&wantedTracks!==trackSignature;
  const tracksRetry=retryTask(fetchTracks);
  const revision=log=>[log.id,log.conversion_revision??0,log.name,log.status];
  function priorityGroups(){
   return visibleGroups().filter(group=>group.logs.some(log=>log.has_track));
  }
  const priorityKey=groups=>JSON.stringify(groups.map(group=>group.logs.filter(log=>log.has_track).map(revision)));
  function cancelPriority(){priority?.controller.abort();priority=null}
  // A stored snapshot contains whole drives, often fewer than twelve. Share its request
  // with the live list only while the same drives and segment revisions still exist.
  function startPriority(groups){
   const top=groups.slice(0,PRIORITY_TRACK_DRIVES);
   const ids=top.map(group=>group.logs.find(log=>log.has_track).id);
   const key=priorityKey(top);
   if(priority?.key===key)return priority.promise;
   cancelPriority();
   const task=priority={key,count:top.length,controller:new AbortController()};
   task.promise=(async()=>{
    try{
     const response=await fetch('api/tracks?ids='+ids.map(encodeURIComponent).join(','),{cache:'no-cache',signal:trackSignal(task.controller.signal)});
     if(!response.ok)throw Error();
     const {routes}=await response.json();
     if(priority!==task)return;
     for(const route of routes)for(const id of route.ids)routeOf.set(id,route);
     syncCards();changed?.();
    }catch{
     if(priority===task){priority=null;if(partialList)tracksRetry.schedule()}
    }
   })();
   return task.promise;
  }
  async function fetchTracks(){
   if(trackRequest||!tracksPending())return;
   const groups=priorityGroups();
   if(partialList){if(groups.length)startPriority(groups);return}
   const signature=wantedTracks,ids=wantedIds,request=trackRequest=new AbortController();
   try{
    if(groups.length>PRIORITY_TRACK_DRIVES&&!priority){
     // During conversion, fetch newly available drives first, even below the first screen.
     const missing=groups.filter(group=>group.logs.some(log=>log.has_track&&!routeOf.get(log.id)?.segments.includes(log.id)));
     await startPriority(missing.length?missing:groups);
    }
    else if(priority)await priority.promise;
    if(trackRequest!==request||signature!==wantedTracks)return;
    const response=await fetch('api/tracks',{cache:'no-cache',signal:trackSignal(request.signal),headers:trackTag&&trackText?{'If-None-Match':trackTag}:{}});
    if(!response.ok&&response.status!==304)throw Error('주행 경로를 불러오지 못했습니다.');
    const text=response.status===304?trackText:await response.text();
    const next=JSON.parse(text).routes;
    if(trackRequest!==request||signature!==wantedTracks)return;
    const byId=new Map();
    for(const route of next)for(const id of route.ids)byId.set(id,route);
    const incomplete=ids.some(id=>!byId.get(id)?.segments.includes(id));
    if(incomplete){
     for(const [id,route] of byId)routeOf.set(id,route);
     tracks??=next;syncCards();changed?.();tracksRetry.schedule();return;
    }
    trackTag=sessionCache.tracksTag=response.headers.get('ETag')??trackTag;
    trackText=sessionCache.tracksText=text;
    tracks=sessionCache.tracks=next;trackSignature=sessionCache.tracksSignature=signature;
    cancelPriority();
    sessionCache.logTracks.clear();tracksRetry.reset();
    routeOf.clear();for(const [id,route] of byId)routeOf.set(id,route);
    syncCards();changed?.();
   }catch{
    if(trackRequest===request&&signature===wantedTracks)tracksRetry.schedule();
   }finally{if(trackRequest===request)trackRequest=null}
  }
  addEventListener('online',()=>{tracksRetry.reset();fetchTracks()});
  if(typeof onPageDispose==='function')onPageDispose(()=>{trackRequest?.abort();trackRequest=null;cancelPriority();tracksRetry.cancel()});
  // After every list: the routes are fetched again only when the logs with GPS (or their conversions) changed.
  function listed(logs,partial=false){
   const withTrack=logs.filter(log=>log.has_track);switcher.hidden=!withTrack.length&&!isMap();
   const signature=JSON.stringify(withTrack.map(revision));
   if(signature!==wantedTracks||partialList!==partial){
    const wasPartial=partialList;partialList=partial;
    wantedTracks=signature;wantedIds=withTrack.map(log=>log.id);
    trackRequest?.abort();trackRequest=null;tracksRetry.reset();
    const groups=priorityGroups();
    if(priority&&wasPartial&&!partial){
     const prefix=groups.slice(0,priority.count);
     if(priorityKey(prefix)!==priority.key)cancelPriority();
    }else cancelPriority();
    // Keep live routes and the overview selection until their replacements arrive.
    // A rejected snapshot must not seed the live list with stale geometry.
    if(partial||wasPartial&&!priority)routeOf.clear();
    else{
     const live=new Set(wantedIds);
     for(const id of routeOf.keys())if(!live.has(id))routeOf.delete(id);
    }
    if(!partial&&!withTrack.length){
     trackSignature=sessionCache.tracksSignature=signature;sessionCache.logTracks.clear();
     tracks=sessionCache.tracks=[];trackTag=sessionCache.tracksTag=null;trackText=sessionCache.tracksText=null;
    }else if(!tracksPending()){
     cancelPriority();routeOf.clear();
     for(const route of tracks)for(const id of route.ids)routeOf.set(id,route);
    }else fetchTracks();
   }
   syncCards();
   // The open drive map follows the list; it closes when its drive is gone.
   changed?.();
  }
  // ② The route on each card with GPS (library.css shows one per layout): a glass inset in the video thumbnail's corner
  // and the map strip that grows out beside it on hover or focus (mouse screens), or a 지도 button left of 재생 (phones
  // and touch screens). The strip and the button open the drive's map (주행 지도); the inset is only a picture.
  // SVGs are rendered lazily: initial viewport cards synchronously (no flash), cards scrolled near the viewport via
  // IntersectionObserver, and remaining off-screen cards in short idle slices so large lists never block the main thread.
  const SYNC_SHAPE_IMMEDIATE=6,pendingShapes=new Map();
  const PENDING_GLYPH='<svg class="route-svg route-placeholder" viewBox="0 0 34 32" width="34" height="32" aria-hidden="true" focusable="false"><path class="shape-placeholder" d="M8 23c3-6 7-3 10-8s5-6 8-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".38"/><circle cx="8" cy="23" r="2.2" fill="currentColor" opacity=".38"/><circle cx="26" cy="9" r="2.5" fill="currentColor" opacity=".55"/></svg>';
  const desktopShape=matchMedia('(min-width:720px) and (hover:hover) and (pointer:fine)');
  desktopShape.addEventListener('change',()=>syncCards());
  let shapeIdle=0,shapeIdleKind=0;
  function renderCardShape(group,route,key){
   if(!group.shape)return;
   const [inset,strip,map]=group.shape,points=route.points;
   if(desktopShape.matches){
    if(inset.dataset.key===key)return;
    inset.dataset.key=key;
    inset.innerHTML=shapeSvg(points,46,46,{pad:.2,stroke:2.6});
    strip.innerHTML=shapeSvg(points,99,99,{grid:true,pad:.16,stroke:3});
   }else{
    if(map.dataset.key===key)return;
    map.dataset.key=key;
    map.firstChild.innerHTML=shapeSvg(points,34,32,{pad:.2,stroke:2.2});
   }
  }
  function flushCardShape(element){
   const item=pendingShapes.get(element);if(!item)return;
   pendingShapes.delete(element);shapeObserver?.unobserve(element);
   renderCardShape(item.group,item.route,item.key);
  }
  const shapeObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
   for(const entry of entries)if(entry.isIntersecting)flushCardShape(entry.target);
  },{rootMargin:'240px 0px'}):null;
  function cancelShapeIdle(){
   if(!shapeIdle)return;
   if(shapeIdleKind===1)window.cancelIdleCallback?.(shapeIdle);else clearTimeout(shapeIdle);
   shapeIdle=0;shapeIdleKind=0;
  }
  if(typeof onPageDispose==='function')onPageDispose(()=>{cancelShapeIdle();pendingShapes.clear()});
  function scheduleShapes(){
   if(shapeIdle||!pendingShapes.size)return;
   const run=deadline=>{
    shapeIdle=0;shapeIdleKind=0;let count=0;
    for(const [el,item] of pendingShapes){
     pendingShapes.delete(el);shapeObserver?.unobserve(el);
     if(el.isConnected)renderCardShape(item.group,item.route,item.key);
     if(++count>=4&&(count>=12||(deadline&&deadline.timeRemaining()<=2)))break;
    }
    if(pendingShapes.size)scheduleShapes();
   };
   if(typeof window.requestIdleCallback==='function'){shapeIdleKind=1;shapeIdle=window.requestIdleCallback(run,{timeout:200})}
   else{shapeIdleKind=2;shapeIdle=setTimeout(()=>run(null),16)}
  }
  function syncCards(){
   let immediate=0;
   for(const group of logGroups.values()){
    if(!group.element)continue;
    const route=groupRoute(group),summary=group.element.querySelector(':scope>summary');
    // While the routes are still on their way, a card whose logs have GPS already shows its 지도 button (without the
    // route's shape yet): it used to pop in beside 재생 seconds after the card.
    const pending=!route&&tracksPending()&&group.logs.some(log=>log.has_track);
    if(!pending&&(!route||route.points.length<2)){
     if(pendingShapes.delete(group.element))shapeObserver?.unobserve(group.element);
     for(const part of group.shape||[])part.remove();group.shape=null;continue;
    }
    if(!group.shape){
     const open=(button)=>event=>{event.preventDefault();event.stopPropagation();if(groupCanMap(group))openMap(group,{opener:event.detail?document.body:button})};
     const inset=document.createElement('span');inset.className='route-inset';inset.setAttribute('aria-hidden','true');
     const strip=document.createElement('button');strip.type='button';strip.className='route-strip';strip.dataset.noRipple='';
     strip.setAttribute('aria-label','주행 지도 열기');strip.setAttribute('aria-haspopup','dialog');strip.title='주행 지도';strip.onclick=open(strip);
     const map=document.createElement('button');map.type='button';map.className='route-map-button';map.dataset.noRipple='';
     map.setAttribute('aria-label','주행 지도 열기');map.setAttribute('aria-haspopup','dialog');map.innerHTML=`<span class="route-glyph">${PENDING_GLYPH}</span><span>지도</span>`;map.onclick=open(map);
     const hydrate=()=>flushCardShape(group.element);
     summary?.addEventListener('pointerenter',hydrate,{passive:true});summary?.addEventListener('focusin',hydrate,{passive:true});
     group.shape=[inset,strip,map];
    }
    const [inset,strip,map]=group.shape;
    if(pending){
     if(pendingShapes.delete(group.element))shapeObserver?.unobserve(group.element);
     if(!strip.hasAttribute('aria-busy')){
      strip.setAttribute('aria-busy','true');strip.replaceChildren();inset.remove();
      delete inset.dataset.key;delete map.dataset.key;map.firstChild.innerHTML=PENDING_GLYPH;
     }
     if(strip.parentNode!==summary)group.thumb.after(strip);
     if(map.parentNode!==group.actions)group.actions.prepend(map);
     continue;
    }
    strip.removeAttribute('aria-busy');
    if(inset.parentNode!==group.thumb)group.thumb.append(inset);
    if(strip.parentNode!==summary)group.thumb.after(strip);
    if(map.parentNode!==group.actions)group.actions.prepend(map);
    const key=route.points.length+':'+route.points[0]+':'+route.points.at(-1),shapeTarget=desktopShape.matches?inset:map;
    if(shapeTarget.dataset.key!==key){
     if(immediate<SYNC_SHAPE_IMMEDIATE||!shapeObserver){
      immediate++;
      if(pendingShapes.delete(group.element))shapeObserver?.unobserve(group.element);
      renderCardShape(group,route,key);
     }else{
      const had=pendingShapes.has(group.element);
      pendingShapes.set(group.element,{group,route,key});
      if(!had)shapeObserver.observe(group.element);
     }
    }
   }
   if(pendingShapes.size)scheduleShapes();

  }

 function pause(){trackRequest?.abort();trackRequest=null;cancelPriority();tracksRetry.cancel()}
 function resume(){if(!tracksRetry.pending)fetchTracks()}
 if(typeof onPageSuspend==='function')onPageSuspend(pause);
 if(typeof onPageResume==='function')onPageResume(resume);
 addEventListener('pageshow',()=>{
  for(const el of pendingShapes.keys()){
   const box=el.getBoundingClientRect();if(box.height&&box.bottom>0&&box.top<innerHeight)flushCardShape(el);
  }
 });
 return {listed,syncCards,visibleGroups,ensureCard,groupRoute,groupCanMap,tracksPending,hasTracks:()=>!!tracks||routeOf.size>0,onChange:callback=>{changed=callback}};
}
