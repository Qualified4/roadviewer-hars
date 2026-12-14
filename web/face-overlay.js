'use strict';
// The device's robot face over the top centre of the picture, drawn by the device's own code (mici_face.wasm) from the
// 20 Hz inputs of the log (data.faceSignals, src/face.rs). Logs converted before that have none, and show no face.
(()=>{
 const el=id=>document.getElementById(id);
 // In the app document.body is a stand-in for the page's root, which an observer refuses.
 const stage=el('videoStage'),page=stage.closest('.replay-page'),canvas=el('miciFace'),show=el('miciFaceShow');
 let replay=null,track=null,player=null,loading=null,failed=false,disposed=false,worker=null;
 let shown=NaN,size='';  // the log time and the canvas size last given to the player

 const bundled=typeof env!=='undefined'&&env.assetsBase,base=bundled||new URL('../../assets/',location.href).href;
 const version=bundled?env.assetVersion:new URL(document.querySelector('script[src*="face-overlay.js"]')?.src||base).search;
 const asset=name=>new URL(name+version,base).href;
 function engine(){
  // One compiled module for every log opened in this tab.
  return globalThis.__rvMiciFace??=import(asset('mici-face.js'))
   .then(async library=>({library,module:await library.loadMiciFace(asset('mici_face.wasm'))}))
   .catch(error=>{globalThis.__rvMiciFace=null;throw error});
 }
 // The canvas moves to the worker for good, so only once the worker has shown that it can draw.
 function workerPlayer(module){
  return new Promise((resolve,reject)=>{
   worker=new Worker(asset('mici-face-player.js'),{type:'module'});
   const post=(type,message,transfer)=>worker.postMessage({type,...message},transfer??[]);
   worker.onerror=event=>{event.preventDefault?.();reject(new Error(event.message||'worker did not start'))};
   worker.onmessage=({data})=>{
    if(data.type==='failed'){reject(new Error(data.message));if(player)stop(data.message);return}
    const surface=canvas.transferControlToOffscreen();
    post('canvas',{canvas:surface},[surface]);
    worker.onerror=event=>stop(event.message);
    resolve({
     open:(source,startedAt)=>post('open',{source,startedAt}),show:time=>post('show',{time}),clear:()=>post('clear'),
     resize:(width,height)=>post('resize',{width,height}),free:()=>worker.terminate(),
    });
   };
   post('load',{module});
  });
 }
 async function pagePlayer({library,module}){
  const {FacePlayer}=await import(asset('mici-face-player.js'));
  return new FacePlayer(new library.MiciFace(module,canvas),canvas);
 }
 function load(){
  loading??=engine().then(async engine=>{
   if(disposed)return;
   let made;
   if(globalThis.Worker&&globalThis.OffscreenCanvas&&canvas.transferControlToOffscreen)
    made=await workerPlayer(engine.module).catch(error=>{worker?.terminate();worker=null;console.warn('robot face draws on the page',error)});
   made??=await pagePlayer(engine);
   if(disposed){made.free();return}
   player=made;replay=null;render();
  }).catch(stop);
 }
 function stop(error){failed=true;canvas.hidden=true;console.warn('robot face unavailable',error)}
 function resize(){
  const scale=window.devicePixelRatio||1,width=Math.round(canvas.offsetWidth*scale),height=Math.round(canvas.offsetHeight*scale);
  if(!player||!width||!height||size===(size=width+'x'+height))return;
  try{player.resize(width,height)}catch(error){stop(error)}
 }
 function render(){
  if(replay!==data){
   const source=data?.faceSignals;replay=data;shown=NaN;
   track=source?.hz>0&&Number.isFinite(source.mono)&&Number.isFinite(source.t)&&source.samples?.length?source:null;
   if(track)player?.open(track,data.timelineStartedAt);
  }
  const i=track?Math.floor((t-track.t)*track.hz+1e-6):-1;
  // Samples start and stop within a few frames of the log's ends.
  const on=!!track&&show.checked&&!failed&&i>=-track.hz/2&&i<track.samples.length+track.hz/2;
  if(!on||!player){
   if(!canvas.hidden){canvas.hidden=true;if(!failed)player.clear()}
   shown=NaN;if(on)load();
   return;
  }
  if(canvas.hidden){canvas.hidden=false;place()}
  const time=Math.max(t,track.t);
  if(time===shown)return;
  shown=time;
  try{player.show(time)}catch(error){stop(error)}
 }
 // The first free place down the middle, over the clock but clear of everything else. Layout boxes, not screen boxes:
 // full screen can be turned a quarter turn.
 function place(){
  if(canvas.hidden)return;
  canvas.style.removeProperty('--face-fit');
  const idle=page.classList.contains('hud-idle'),base=canvas.offsetTop,middle=stage.clientWidth/2,full=[canvas.offsetWidth,canvas.offsetHeight];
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
   box(el('videoFcw'),true),box(stage.querySelector('.video-hud')),
   map.classList.contains('no-room')?null:box(map),gear,
  ].filter(Boolean);
  const edge=stage.clientWidth>520?12:8,gap=edge<12?4:8,bottom=stage.clientHeight-edge;
  // Full size if that stays in the upper half, else smaller beside the map, else wherever the largest fits.
  const places=[1,.75,.6].map(fit=>{
   const left=middle-full[0]*fit/2,right=middle+full[0]*fit/2,height=full[1]*fit,near=around.filter(b=>b.right>left&&b.left<right);
   const top=[base+edge,...near.map(b=>Math.ceil(b.bottom+gap))].sort((a,b)=>a-b)
    .find(top=>top>=base+edge&&top+height<=bottom&&near.every(b=>top>=b.bottom||top+height<=b.top));
   return {fit,top,height};
  }).filter(place=>place.top!==undefined);
  const best=places.find(place=>place.top+place.height<=stage.clientHeight/2)??places[0];
  if(best){
   if(best.fit<1)canvas.style.setProperty('--face-fit',String(best.fit));
   canvas.style.setProperty('--face-top',best.top-base+'px');
  }
  canvas.classList.toggle('no-room',!best);
  resize();
 }
 show.addEventListener('change',render);
 // What appears, goes or changes size around the face moves it.
 const changes=new MutationObserver(place);
 changes.observe(page,{attributes:true,attributeFilter:['class']});
 for(const id of ['videoFcw','videoDriveHud','videoMap']){const e=el(id);if(e)changes.observe(e,{attributes:true,attributeFilter:['hidden','class','style']})}
 const sizes=new ResizeObserver(place);
 for(const e of [stage,stage.querySelector('.video-title'),stage.querySelector('.video-hud'),el('videoDriveHud')])if(e)sizes.observe(e);
 if(typeof onPageDispose==='function')onPageDispose(()=>{disposed=true;player?.free();worker?.terminate();player=null});
 window.renderMiciFace=render;
 if(typeof data!=='undefined'&&data)render();
})();
