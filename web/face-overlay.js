'use strict';
// The device's robot face over the top centre of the picture, drawn by the device's own code (mici_face.wasm) from the
// 20 Hz inputs of the log (data.faceSignals, src/face.rs). Logs converted before that have none, and show no face.
(()=>{
 const el=id=>document.getElementById(id);
 // In the app document.body is a stand-in for the page's root, which an observer refuses.
 const stage=el('videoStage'),canvas=el('miciFace'),show=el('miciFaceShow');
 const panel=el('miciPrompt');
 // Scene::SteerSat (openpilot-mici-face scene.rs): while the face shows the yoke, its steering-limit prompt stays hidden.
 const STEER_SAT=49;
 let currentPrompt=null,promptAt=null,scene=-1;
 function setPrompt(prompt){promptAt=prompt;displayPrompt(prompt?.steerSat&&scene===STEER_SAT?null:prompt)}
 function setScene(next){scene=next;setPrompt(promptAt)}
 function displayPrompt(prompt){
  if(prompt===currentPrompt)return;
  currentPrompt=prompt;
  panel.hidden=!prompt;
  panel.firstElementChild.textContent=prompt?.title||'';
  panel.lastElementChild.textContent=prompt?.reason||'';
 }
 const FACE_THROTTLE_MS=32.3,coarse=matchMedia('(pointer:coarse)');
 let replay=null,track=null,player=null,loading=null,failed=false,disposed=false,worker=null;
 let shown=NaN,size='',lastSentAt=-Infinity;  // the log time, canvas size, and last send timestamp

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
    if(data.type==='scene'){setScene(data.scene);return}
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
  return new FacePlayer(new library.MiciFace(module,canvas),canvas,setScene);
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
 function stop(error){failed=true;canvas.hidden=true;setPrompt(null);console.warn('robot face unavailable',error)}
 function resize(){
  const scale=window.devicePixelRatio||1,width=Math.round(canvas.offsetWidth*scale),height=Math.round(canvas.offsetHeight*scale);
  if(!player||!width||!height||size===(size=width+'x'+height))return;
  try{player.resize(width,height)}catch(error){stop(error)}
 }
 function render(lazy=false){
  const changed=replay!==data;
  if(changed){
   const source=data?.faceSignals;replay=data;shown=NaN;lastSentAt=-Infinity;
   track=source?.hz>0&&Number.isFinite(source.mono)&&Number.isFinite(source.t)&&source.samples?.length?source:null;
   if(track)player?.open(track,data.timelineStartedAt);
  }
  const i=track?Math.floor((t-track.t)*track.hz+1e-6):-1;
  // Samples start and stop within a few frames of the log's ends.
  const on=!!track&&show.checked&&!failed&&i>=-track.hz/2&&i<track.samples.length+track.hz/2;
  if(!on||!player){
   scene=-1;setPrompt(null);
   if(!canvas.hidden){canvas.hidden=true;if(!failed)player.clear()}
   shown=NaN;lastSentAt=-Infinity;if(on)load();
   return;
  }
  const revealed=canvas.hidden;
  if(revealed){canvas.hidden=false;place()}
  // Prompt ranges are independent of animation preroll and end immediately on Critical.
  setPrompt(track.prompts?.find(p=>p.start<=i&&i<p.end)??null);
  const time=Math.max(t,track.t);
  if(time===shown)return;
  const now=performance.now();
  if(coarse.matches&&lazy===true&&!changed&&!revealed&&Number.isFinite(shown)&&now-lastSentAt<FACE_THROTTLE_MS)return;
  shown=time;lastSentAt=now;
  try{player.show(time)}catch(error){stop(error)}
 }
 // Always at the top centre, over the clock, title, sign or map: only the collision banner moves it down, to right below
 // the banner. A banner that has itself gone under the small map (placeFcwBanner) leaves the top free. Layout boxes, not screen boxes: full screen can be turned a quarter turn.
 function place(){
  if(canvas.hidden)return;
  const banner=el('videoFcw'),edge=stage.clientWidth>520?10:8;
  const below=banner.offsetHeight&&banner.offsetTop<stage.clientHeight/2?banner.offsetTop+banner.offsetHeight+4-canvas.offsetTop:0;
  const top=Math.max(edge,below);
  canvas.style.setProperty('--face-top',top+'px');
  panel.style.setProperty('--face-top',top+canvas.offsetHeight+'px');
  resize();
 }
 show.addEventListener('change',render);
 new MutationObserver(place).observe(el('videoFcw'),{attributes:true,attributeFilter:['hidden','style']});
 const sizes=new ResizeObserver(place);
 for(const e of [stage,el('videoFcw')])sizes.observe(e);
 if(typeof onPageDispose==='function')onPageDispose(()=>{disposed=true;player?.free();worker?.terminate();player=null});
 window.renderMiciFace=render;
 if(typeof data!=='undefined'&&data)render();
})();
