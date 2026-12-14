'use strict';
// The device's robot face over the top left of the picture, drawn by the device's own code (mici_face.wasm) from the
// 20 Hz inputs of the log (data.faceSignals, src/face.rs). Logs converted before that have none, and show no face.
(()=>{
 const PREROLL=10;  // seconds of inputs the scenes need before a jump shows what the device showed
 const el=id=>document.getElementById(id);
 // In the app document.body is a stand-in for the page's root, which an observer refuses.
 const stage=el('videoStage'),page=stage.closest('.replay-page'),canvas=el('miciFace'),show=el('miciFaceShow'),context=canvas.getContext('2d');
 let replay=null,track=null,face=null,loading=null,failed=false,disposed=false;
 let cursor=-1,clock=NaN;  // the last sample stepped, and the log time stepped to

 function engine(){
  // In the app the page runs inside a module bundle (env); by itself, next to its assets.
  const bundled=typeof env!=='undefined'&&env.assetsBase,base=bundled||new URL('../../assets/',location.href).href;
  const version=bundled?env.assetVersion:new URL(document.querySelector('script[src*="face-overlay.js"]')?.src||base).search;
  // One compiled module for every log opened in this tab.
  return globalThis.__rvMiciFace??=import(new URL('mici-face.js'+version,base).href)
   .then(async library=>({library,module:await library.loadMiciFace(new URL('mici_face.wasm'+version,base))}))
   .catch(error=>{globalThis.__rvMiciFace=null;throw error});
 }
 function load(){
  loading??=engine().then(({library,module})=>{
   if(disposed)return;
   face=new library.MiciFace(module,canvas);render();
  }).catch(error=>{failed=true;canvas.hidden=true;console.warn('robot face unavailable',error)});
 }
 // Samples hold only what changed. Unchanged fields share their values, so a whole log costs little.
 function expand(source){
  if(!(source?.hz>0)||!Number.isFinite(source.mono)||!Number.isFinite(source.t)||!source.samples?.length)return null;
  let held={};
  return {hz:source.hz,start:source.t,mono:source.mono,samples:source.samples.map(changes=>held={...held,...changes})};
 }
 const sampleTime=i=>track.start+i/track.hz;
 const monotonic=time=>track.mono+time-track.start;
 function step(time,i){
  const signals=track.samples[i],wall=data.timelineStartedAt;
  // The greeting at ignition depends on the hour, which the log keeps in UTC.
  if(signals.local_hour===undefined&&Number.isFinite(wall))signals.local_hour=new Date((wall+time)*1000).getHours();
  face.step(monotonic(time),signals);clock=time;cursor=i;
 }
 function advance(time,i){
  if(!(time>=clock&&time-clock<=1)){
   face.restart();cursor=-1;clock=NaN;
   const from=time-PREROLL,first=track.samples[0];
   // A log that begins mid-drive: the car had been in its first state for a while. Without that the face would
   // greet the driver at the start of every segment.
   const ignition=first.started&&first.started_time>monotonic(track.start)-PREROLL;
   if(from<track.start&&!ignition)for(let at=from;at<track.start;at+=1/track.hz)step(at,0);
   cursor=Math.max(0,Math.ceil((from-track.start)*track.hz))-1;
  }
  while(cursor<i)step(sampleTime(cursor+1),cursor+1);
  if(time>clock)step(time,i);
 }
 function resize(){
  const scale=window.devicePixelRatio||1,width=Math.round(canvas.offsetWidth*scale),height=Math.round(canvas.offsetHeight*scale);
  if(width&&height&&(canvas.width!==width||canvas.height!==height)){canvas.width=width;canvas.height=height;return true}
  return false;
 }
 function render(){
  if(replay!==data){replay=data;track=expand(data?.faceSignals);clock=NaN}
  const i=track?Math.floor((t-track.start)*track.hz+1e-6):-1;
  // Samples start and stop within a few frames of the log's ends.
  const on=!!track&&show.checked&&!failed&&i>=-track.hz/2&&i<track.samples.length+track.hz/2;
  if(!on||!face){
   if(!canvas.hidden)canvas.hidden=true;
   clock=NaN;if(on)load();
   return;
  }
  const appeared=canvas.hidden,time=Math.max(t,track.start);
  if(appeared){canvas.hidden=false;place()}
  if(!appeared&&time===clock)return;
  try{advance(time,Math.max(0,Math.min(i,track.samples.length-1)));paint()}
  catch(error){failed=true;canvas.hidden=true;console.warn('robot face stopped',error)}
 }
 function paint(){
  context.clearRect(0,0,canvas.width,canvas.height);
  face.render({x:0,y:0,width:canvas.width,height:canvas.height});
 }
 // The first free place down the left side. Layout boxes, not screen boxes: full screen can be turned a quarter turn.
 function place(){
  if(canvas.hidden)return;
  canvas.style.removeProperty('--face-fit');
  const idle=page.classList.contains('hud-idle'),left=canvas.offsetLeft,full=[canvas.offsetWidth,canvas.offsetHeight];
  const box=(element,centred=false)=>{
   if(!element||element.hidden||!element.offsetWidth)return null;
   const x=element.offsetLeft-(centred?element.offsetWidth/2:0);
   return {left:x,right:x+element.offsetWidth,top:element.offsetTop,bottom:element.offsetTop+element.offsetHeight};
  };
  // The gear row is lifted by a translation, off the corner while the controls are up (style.css, .video-gap).
  const map=el('videoMap'),drive=el('videoDriveHud'),gear=box(drive);
  if(gear){const style=getComputedStyle(drive),px=name=>parseFloat(style.getPropertyValue(name))||0;gear.top-=px('--gap-cover')+(idle?0:px('--hud-h')+8)}
  const around=[
   idle?null:box(stage.querySelector('.video-title')),idle?null:box(stage.querySelector('.video-tools')),
   box(el('recordedTime'),true),box(el('videoFcw'),true),box(stage.querySelector('.video-hud')),
   map.classList.contains('no-room')?null:box(map),gear,
  ].filter(Boolean);
  const edge=left,gap=edge<12?4:8,bottom=stage.clientHeight-edge;
  // A phone's picture has no full-size place left while both the controls and a collision warning are up.
  let top;
  for(const fit of [1,.75]){
   const right=left+full[0]*fit,height=full[1]*fit,near=around.filter(b=>b.right>left&&b.left<right);
   top=[edge,...near.map(b=>Math.ceil(b.bottom+gap))].sort((a,b)=>a-b)
    .find(top=>top+height<=bottom&&near.every(b=>top>=b.bottom||top+height<=b.top));
   if(top===undefined)continue;
   if(fit<1)canvas.style.setProperty('--face-fit',String(fit));
   canvas.style.setProperty('--face-top',top+'px');break;
  }
  canvas.classList.toggle('no-room',top===undefined);
  // A new size clears the canvas. The scene itself goes on from where it was.
  if(resize()&&Number.isFinite(clock))paint();
 }
 show.addEventListener('change',render);
 // What appears, goes or changes size around the face moves it.
 const changes=new MutationObserver(place);
 changes.observe(page,{attributes:true,attributeFilter:['class']});
 for(const id of ['videoFcw','recordedTime','videoDriveHud','videoMap']){const e=el(id);if(e)changes.observe(e,{attributes:true,attributeFilter:['hidden','class','style']})}
 const sizes=new ResizeObserver(place);
 for(const e of [stage,stage.querySelector('.video-title'),stage.querySelector('.video-hud'),el('videoDriveHud')])if(e)sizes.observe(e);
 if(typeof onPageDispose==='function')onPageDispose(()=>{disposed=true;face?.free();face=null});
 window.renderMiciFace=render;
 if(typeof data!=='undefined'&&data)render();
})();
