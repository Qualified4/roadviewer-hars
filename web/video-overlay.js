'use strict';
(()=>{
 const layer=document.getElementById('videoOverlay'),context=layer.getContext('2d'),video=document.getElementById('video'),button=document.getElementById('videoOverlayToggle'),status=document.getElementById('overlayStatus');
 let boxOpacity=.3;
 const opacitySlider=document.getElementById('ccncOpacity'),opacityValue=document.getElementById('ccncOpacityValue');
 try{const saved=localStorage.getItem('roadviewer-ccnc-opacity');if(saved!==null&&Number.isFinite(Number(saved)))boxOpacity=Math.max(0,Math.min(1,Number(saved)))}catch{}
 const syncOpacity=()=>{opacitySlider.value=String(Math.round(boxOpacity*100));opacityValue.textContent=opacitySlider.value+'%'};
 syncOpacity();
 guardRangeSlider(opacitySlider,()=>{boxOpacity=Number(opacitySlider.value)/100;syncOpacity();render()},()=>{try{localStorage.setItem('roadviewer-ccnc-opacity',String(boxOpacity))}catch{}});
let bsdHeight=.8;
 const bsdSlider=document.getElementById('bsdHeight'),bsdValue=document.getElementById('bsdHeightValue');
 try{const saved=localStorage.getItem('roadviewer-bsd-height');if(saved!==null&&Number.isFinite(Number(saved)))bsdHeight=Math.max(0,Math.min(3,Number(saved)))}catch{}
 const syncBsdHeight=()=>{bsdSlider.value=String(Math.round(bsdHeight*100));bsdValue.textContent=bsdHeight.toFixed(2)+' m'};
 syncBsdHeight();guardRangeSlider(bsdSlider,()=>{bsdHeight=Number(bsdSlider.value)/100;syncBsdHeight();render()},()=>{try{localStorage.setItem('roadviewer-bsd-height',String(bsdHeight))}catch{}});
 let boxHeight=1.3;
 const boxHeightSlider=document.getElementById('ccncBoxHeight'),boxHeightValue=document.getElementById('ccncBoxHeightValue');
 try{const saved=localStorage.getItem('roadviewer-ccnc-box-height');if(saved!==null&&Number.isFinite(Number(saved)))boxHeight=Math.max(0,Math.min(3,Number(saved)))}catch{}
 const syncBoxHeight=()=>{boxHeightSlider.value=String(Math.round(boxHeight*100));boxHeightValue.textContent=boxHeight.toFixed(2)+' m'};
 syncBoxHeight();guardRangeSlider(boxHeightSlider,()=>{boxHeight=Number(boxHeightSlider.value)/100;syncBoxHeight();render()},()=>{try{localStorage.setItem('roadviewer-ccnc-box-height',String(boxHeight))}catch{}});
 // The box height and opacity only shape the 3D box: disabled (still shown) while 차량 박스 is off.
 const boxSwitch=document.getElementById('vehicleBoxes'),syncBoxControls=()=>{for(const id of ['ccncBoxHeight','ccncOpacity'])for(const control of [document.getElementById(id),document.getElementById(id+'Reset')])control.disabled=!boxSwitch.checked};
 syncBoxControls();boxSwitch.addEventListener('change',syncBoxControls);
 let enabled=true,raised=true,heightCm=60;
 try{const saved=localStorage.getItem('roadviewer-overlay-height-cm');if(saved!==null&&Number.isFinite(Number(saved)))heightCm=Math.max(0,Math.min(200,Math.round(Number(saved))))}catch{}
 const heightButton=document.getElementById('overlayHeight');
 try{raised=localStorage.getItem('roadviewer-overlay-height')!=='false'}catch{}
 heightButton.setAttribute('aria-pressed',String(raised));
 try{enabled=localStorage.getItem('roadviewer-video-overlay')!=='false'}catch{}
 button.setAttribute('aria-pressed',String(enabled));
 // Fade stays on the compositor; height interpolation shares the existing replay tick.
 let fade=null,heightMotion=null,displayHeight=raised?heightCm:0;
 layer.style.opacity=enabled?'1':'0';
 function currentHeight(){
  if(heightMotion){
   const p=motionAllowed()?Math.min(1,(performance.now()-heightMotion.start)/250):1;
   const eased=p*p*(3-2*p);
   displayHeight=heightMotion.from+(heightMotion.to-heightMotion.from)*eased;
   if(p===1)heightMotion=null;
  }
  return displayHeight;
 }
 function moveHeight(){
  const from=currentHeight(),to=raised?heightCm:0;
  heightMotion=motionAllowed()&&enabled&&!video.hidden&&from!==to?{from,to,start:performance.now()}:null;
  if(!heightMotion)displayHeight=to;
  render();
 }
 let lastRoadMotion=0,boxAnimating=false;
 window.renderVideoOverlayMotion=()=>{
  if(!data)return;const frame=data.frames[idx],signals=frame.roadSignals??frame.ccncRoad;
  const animated=enabled&&playing&&motionAllowed()&&((on('ccncTargets')&&boxAnimating)||(on('ccncRoad')&&(signals?.blinkerLeft||signals?.blinkerRight))||(on('bsdWalls')&&bsdHeight>0&&blindspotLevels(data.frames,idx,frame.t).some(v=>v>0)));
  if(heightMotion||animated&&performance.now()-lastRoadMotion>=1000/30){lastRoadMotion=performance.now();window.renderVideoOverlay(frame,frameAvailable(frame))}
 };
 matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change',()=>{
  if(!motionAllowed()){fade?.finish();currentHeight();render()}
 });
 // Display switches, read dozens of times a frame: the element is looked up again only if it was replaced.
 const switches=new Map(),on=id=>{let e=switches.get(id);if(!e?.isConnected){e=document.getElementById(id);switches.set(id,e)}return e.checked};
 // The stage size, read when it changes (ResizeObserver below) rather than after the DOM writes of every draw.
 // On a phone or tablet the canvas is drawn at no more than OVERLAY_PIXELS: over a full-screen video on a large
 // high-density screen (a Fold's inner one: 933x704 at 2.6 = 4.5 million pixels) it halved the frame rate and dropped
 // video frames (measured on the device, full screen, 6 s each: 75 fps and 17 dropped frames at 4.5 MP, 105 and 1 at
 // 2.4 MP). Never under 1; mouse devices (desktop GPUs) keep the screen's own density.
 const OVERLAY_PIXELS=2.4e6,coarse=matchMedia('(pointer:coarse)');
 const overlayScale=(w,h)=>{const dpr=devicePixelRatio||1;return coarse.matches?Math.max(1,Math.min(dpr,Math.sqrt(OVERLAY_PIXELS/Math.max(1,w*h)))):dpr};
 let stageSize=null;const measureStage=()=>{const box=layer.parentElement;stageSize=[box.clientWidth,box.clientHeight]};
 const paint=createOverlayPainter(context),compare=$('overlayCompare'),mode=$('overlayMode');
 const output=document.createElement('canvas');
 output.id='workerOverlay';output.hidden=true;output.width=output.height=0;
 output.setAttribute('aria-hidden','true');layer.after(output);
 let bitmapContext,worker,disposed=false,generation=0,epoch=0,seq=0,busy=null,pending=null;
 let alarm,slowCount=0,sentSettings=null,selected=false,modeName='기존 방식';
 const state=overlayPlayback;
 const workerURL=()=>{
  const base=typeof env!=='undefined'&&env.assetsBase;
  const url=new URL('overlay-worker.js',base||new URL('../../assets/',location.href));
  url.search=base?env.assetVersion:new URL(document.querySelector('script[src*="video-overlay.js"]').src).search;
  return url;
 };
 const showMode=name=>{
  modeName=name;
  compare.textContent=selected?'기존으로 복귀':'별도 스레드로 비교';
  mode.textContent='겹쳐보기 · '+name+(state.failure?' · '+state.failure:'');
 };
 function invalidate(){
  epoch++;slowCount=0;
  if(pending){overlayStats.drop();pending=null}
  // A stale job still occupies the worker until its reply. Never queue behind it twice.
  if(busy&&!busy.stale){overlayStats.drop();busy.stale=true}
 }
 function releaseOutput(){
  if(output.hidden)return;
  output.hidden=true;
  bitmapContext.transferFromImageBitmap(null);
  output.width=output.height=0;
 }
 function stop(reason=''){
  generation++;invalidate();clearTimeout(alarm);
  if(worker){worker.onmessage=worker.onerror=worker.onmessageerror=null;worker.terminate()}
  worker=busy=sentSettings=null;state.ready=false;selected=false;
  state.failure=reason;overlayStats.end(reason||'방식 변경');
  showMode('기존 방식');
  if(!disposed&&data)render();else releaseOutput();
 }
 function start(){
  if(disposed)return;
  state.failure='';
  if(!window.Worker||!window.OffscreenCanvas||!(bitmapContext=output.getContext('bitmaprenderer')))return stop('지원 안 됨');
  selected=true;showMode('별도 스레드 시작 중');
  const gen=++generation;
  try{
   worker=new Worker(workerURL());
   alarm=setTimeout(()=>stop('시작 시간 초과'),10000);
   worker.onerror=e=>{e.preventDefault();if(gen===generation)stop('워커 오류')};
   worker.onmessageerror=()=>{if(gen===generation)stop('전송 오류')};
   worker.onmessage=({data:m})=>{
    if(disposed||gen!==generation){m.bitmap?.close();return}
    if(m.error)return stop(m.error==='font'?'글꼴 로드 실패':'그리기 오류');
    if(m.ready){
     const font='700 12px "Pretendard Variable"';
     document.fonts.load(font).then(faces=>{
      if(disposed||gen!==generation)return;
      context.save();context.font=font;
      const width=context.measureText('차량 123.4 m').width;context.restore();
      if(!faces.length||width!==m.width)return stop('글꼴 불일치');
      clearTimeout(alarm);overlayStats.end('방식 변경');state.ready=true;showMode('별도 스레드 준비됨');
     }).catch(()=>{if(gen===generation)stop('글꼴 로드 실패')});
     return;
    }
    receive(m);
   };
  }catch{stop('워커 시작 실패')}
 }
 compare.onclick=()=>selected?stop():start();
 output.addEventListener('contextlost',()=>{if(selected)stop('그리기 오류')});
 if(typeof onPageDispose==='function')onPageDispose(()=>{disposed=true;stop()});
 if(typeof onPageSuspend==='function')onPageSuspend(()=>stop());
 window.addEventListener('pagehide',()=>{if(selected)stop()});
 state.reset=()=>{
  if(busy||!output.hidden){invalidate();if(!disposed&&data&&!output.hidden)render()}
 };
 function submit(job){
  busy=job;
  const {scene,epoch,seq}=job,at=performance.now();
  if(sentSettings===scene.settings)delete scene.settings;
  else sentSettings=scene.settings;
  try{
   worker.postMessage({scene,epoch,seq});
   overlayStats.clone(performance.now()-at);
   alarm=setTimeout(()=>stop('워커 응답 없음'),500);
  }catch{stop('전송 실패')}
 }
 function receive(m){
  if(!busy||m.seq!==busy.seq||m.epoch!==busy.epoch||m.t!==busy.scene.t){
   m.bitmap?.close();overlayStats.drop();return;
  }
  clearTimeout(alarm);
  const job=busy;busy=null;
  if(job.stale||job.epoch!==epoch){
   m.bitmap.close();
  }else{
   overlayStats.complete(m.draw);
   // Three consecutive late poses span multiple 20 Hz video frames, unlike a single GC pause.
   slowCount=performance.now()-job.at>50?slowCount+1:0;
   if(slowCount>=3){m.bitmap.close();overlayStats.drop();stop('50ms 초과 3회 연속');return}
   try{
    if(output.width!==m.bitmap.width||output.height!==m.bitmap.height){output.width=m.bitmap.width;output.height=m.bitmap.height}
    bitmapContext.transferFromImageBitmap(m.bitmap);
   }catch{m.bitmap.close();stop('그림 전달 실패');return}
   if(output.hidden){
    output.hidden=false;layer.hidden=true;layer.width=layer.height=0;
    showMode('별도 스레드');
   }
   state.presented=m.seq;overlayStats.present(job.at);
  }
  if(pending){const next=pending;pending=null;submit(next)}
 }
 const switchIds='lanes edges modelPath gapTarget ccncRoad ccncTargets vehicleBoxes boxLabels boxLabelsBelow bsdWalls bsdLabels targetLabels liveTracks hideScc leads radarCenter radarLeft radarRight pointLabels liveTrackLabels hideLabels trackLabels yRelLabels speedLabels relativeSpeedLabels'.split(' ');
 let settings;
 function readSettings(){
  if(!settings||settings.boxHeight!==boxHeight||settings.boxOpacity!==boxOpacity||settings.bsdHeight!==bsdHeight||
     settings.leadMark!==leadMark||settings.modelPathWidth!==modelPathWidth||switchIds.some(id=>settings[id]!==on(id))){
   settings={boxHeight,boxOpacity,bsdHeight,leadMark,modelPathWidth};
   for(const id of switchIds)settings[id]=on(id);
   invalidate();overlayStats.end('설정 변경');
  }
  return settings;
 }
 function prepareScene(f,height,geometry,asyncDraw){
  const settings=readSettings(),frames=data.frames,current=frames[idx];
  const ccncEntries=settings.ccncTargets?ccncBoxTransitions(frames,idx,t):[],leadHistory=[];
  boxAnimating=ccncEntries.some(entry=>entry.animated);
  for(const {shift} of ccncEntries)if(shift&&settings.ccncRoad){
   const road=frames[shift.index]?.ccncRoad;
   if([1,3].includes(road?.target)&&road.distance>0&&Math.abs(road.distance-shift.x)<3)leadHistory.push(shift.index);
  }
  const stateAt=(duration,settle)=>['blinkerLeft','blinkerRight'].map(key=>settings.ccncRoad?blinkerMorphState(frames,idx,t,key,duration,settle):{progress:0,settling:false,start:null});
  const states=stateAt(BLINKER_MORPH,BLINKER_SETTLE),slow=stateAt(1.3,1.6);
  const starts=states.map(({start})=>{
   if(start===null)return null;
   const {odometer,egoSpeedKph,ccncRoad,ccncTargets,overlay}=frames[nearest(start)];
   return {odometer,egoSpeedKph,ccncRoad,ccncTargets,overlay:{pathX:overlay?.pathX}};
  });
  const markings=[null,laneMarkingStyle(f,1),laneMarkingStyle(f,2)];
  let frame=f;
  if(asyncDraw){
   // overlayAt uses inherited and non-enumerable lazy properties. Structured clone loses them.
   const o=f.overlay,overlay={markers:o.markers,heightDirection:o.heightDirection};
   if(f.valid){
    overlay.lanes=o.lanes;
    if(settings.lanes){overlay.laneBands=o.laneBands;if(markings.some(m=>m?.type==='dashed'))overlay.laneDashBands=o.laneDashBands}
    if(settings.edges){overlay.edges=o.edges;overlay.edgeBands=o.edgeBands}
    if(settings.ccncRoad){overlay.targetSections=o.targetSections;overlay.targetLine=o.targetLine}
    if(settings.modelPath||settings.gapTarget||settings.ccncRoad){
     overlay.pathX=o.pathX;overlay.pathProjection=o.pathProjection;overlay.pathSides=o.pathSides;
     if(!overlay.pathProjection?.length||!overlay.pathSides?.length)overlay.path=o.path;
    }
    if(settings.bsdWalls){overlay.blindspotX=o.blindspotX;overlay.blindspotPaths=o.blindspotPaths}
   }
   const {valid,ccncRoad,roadSignals,ccncTargets,lp,es,gapTarget,odometer,egoSpeedKph,liveTracksValid,liveTracks,radarTargets,leads,selected}=f;
   frame={overlay,valid,ccncRoad,roadSignals,ccncTargets,lp,es,gapTarget,odometer,egoSpeedKph,liveTracksValid,liveTracks,radarTargets,leads,selected};
  }
  return {...geometry,frame,t,raise:height,settings,ccncEntries,leadHistory,states,slow,starts,markings,
   fcwActive:f.fcw===true||!!(typeof fcwSpanAt==='function'&&fcwSpanAt(f.t)),brake:targetBrakeLevel(frames,idx),
   controlState:window.rvControlState?.(t)??null,blindspots:settings.bsdWalls?blindspotLevels(frames,idx,f.t):[],
   motion:motionAllowed(),small:coarse.matches||!!document.fullscreenElement,cameraHeight:current?.cameraInfo?.height,egoSpeed:current?.egoSpeedKph};
 }
 function dimensions(){
  if(!stageSize)measureStage();
  const [w,h]=stageSize,dpr=overlayScale(w,h);
  const ratio=video.videoWidth&&video.videoHeight?Math.min(w/video.videoWidth,h/video.videoHeight):0;
  const vw=video.videoWidth*ratio,vh=video.videoHeight*ratio;
  return {w,h,dpr,width:Math.round(w*dpr),height:Math.round(h*dpr),vw,vh,left:(w-vw)/2,top:(h-vh)/2};
 }
 let lastSize;
 window.renderVideoOverlay=(frame,available,at)=>{
  const height=currentHeight(),g=dimensions(),{w,h,width,height:pixelHeight,dpr}=g;
  boxAnimating=false;
  if(!lastSize||lastSize.w!==w||lastSize.h!==h||lastSize.dpr!==dpr||lastSize.vw!==g.vw||lastSize.vh!==g.vh){
   lastSize=g;invalidate();overlayStats.end('크기 변경');at=undefined;
  }
  const off=!enabled&&!fade,missingWide=!off&&!video.hidden&&available&&videoSource==='wide'&&!frame.overlay?.wide;
  const hidden=off||video.hidden||missingWide;
  const message=off?'':video.hidden?'영상이 있는 구간에서 표시됩니다.':
   !available?'이 구간에는 로그 데이터가 없습니다.':
   missingWide?'와이드 카메라 보정·센서 정보가 없습니다. 이전 변환 데이터는 로그 재분석이 필요합니다.':
   !frame.overlay?'카메라 보정·센서 정보가 없어 겹쳐 표시할 수 없습니다.':'';
  if(status.textContent!==message)status.textContent=message;
  const draw=!hidden&&!message&&g.vw>0&&g.vh>0;
  const asyncDraw=draw&&state.ready&&at!==undefined&&!fade&&!heightMotion;
  if(!asyncDraw){
   if(busy||pending)invalidate();
   releaseOutput();
   if(layer.hidden!==hidden)layer.hidden=hidden;
   if(layer.width!==width||layer.height!==pixelHeight){layer.width=width;layer.height=pixelHeight}
   context.resetTransform();context.clearRect(0,0,width,pixelHeight);context.setTransform(dpr,0,0,dpr,0,0);
  }
  if(!draw){overlayStats.end(off?'꺼짐':message||'영상 대기');return}
  if(fade||heightMotion)overlayStats.end('화면 전환');
  const scene=prepareScene(frame,height,g,asyncDraw),before=performance.now();
  if(at!==undefined)overlayStats.request(before-at);
  if(asyncDraw){
   const job={scene,at,epoch,seq:++seq};
   if(busy){if(pending)overlayStats.replace();pending=job}
   else submit(job);
   return seq;
  }
  paint(scene);
  if(at!==undefined){overlayStats.complete(performance.now()-before);overlayStats.present(at)}
 };
 state.summary=()=>{
  measureStage();
  const {w,h,vw,vh,dpr}=dimensions(),c=output.hidden?layer:output;
  return ['겹쳐보기 · '+modeName+(state.failure?' · '+state.failure:''),
   '화면 '+innerWidth+'×'+innerHeight+' CSS px · DPR '+devicePixelRatio,
   '스테이지 '+w+'×'+h+' · 영상 영역 '+vw.toFixed(1)+'×'+vh.toFixed(1)+' CSS px',
   '원본 '+video.videoWidth+'×'+video.videoHeight+' · 캔버스 '+c.width+'×'+c.height+' px',
   '배율 '+dpr.toFixed(3)+' · 실제 '+(w?c.width/w:0).toFixed(3)+'×'+(h?c.height/h:0).toFixed(3),
   '모바일 '+Number(phoneLayout.matches)+' · 분할 '+Number(document.body.classList.contains('split-view'))+' · 축소 '+Number(document.body.classList.contains('compact-media'))+' · 전체 화면 '+Number(!!document.fullscreenElement),
   overlayStats.summary()].join('\n');
 };

 heightButton.onclick=()=>{raised=!raised;heightButton.setAttribute('aria-pressed',String(raised));try{localStorage.setItem('roadviewer-overlay-height',String(raised))}catch{}moveHeight()};
 button.onclick=()=>{
  if(!output.hidden)render();
  const opacity=layer.hidden?0:Number(getComputedStyle(layer).opacity);
  if(fade){fade.onfinish=null;fade.cancel();fade=null}enabled=!enabled;
  button.setAttribute('aria-pressed',String(enabled));
  try{localStorage.setItem('roadviewer-video-overlay',String(enabled))}catch{}
  layer.style.opacity=enabled?'1':'0';
  if(motionAllowed()&&!video.hidden){
   fade=layer.animate([{opacity},{opacity:enabled?1:0}],{duration:200,easing:'cubic-bezier(.4,0,.2,1)'});
   fade.onfinish=()=>{fade=null;render()};
  }
  render();
 };
 const heightDialog=document.getElementById('overlayHeightDialog'),settingsButton=document.getElementById('overlayHeightSettings'),slider=document.getElementById('overlayHeightRange'),value=document.getElementById('overlayHeightValue');
 let oldOverflow='';
 const syncHeight=()=>{slider.value=String(heightCm);value.textContent=heightCm+' cm';heightButton.title='차량 위치 표식을 지면에서 '+heightCm+'cm 높이고 바닥까지 연결합니다.'};
 const setHeight=(cm,save=false)=>{heightCm=Math.max(0,Math.min(200,Math.round(Number(cm)||0)));syncHeight();if(save)try{localStorage.setItem('roadviewer-overlay-height-cm',String(heightCm))}catch{}moveHeight()};
 guardRangeSlider(slider,()=>setHeight(slider.value,false),()=>setHeight(slider.value,true));document.getElementById('overlayHeightReset').onclick=()=>setHeight(60,true);
 settingsButton.onclick=()=>{if(heightDialog.open)return;oldOverflow=document.body.style.overflow;document.body.style.overflow='hidden';heightDialog.showModal();document.getElementById('overlayHeightClose').focus({preventScroll:true})};
 const closeHeight=()=>heightDialog.close();document.getElementById('overlayHeightClose').onclick=closeHeight;
 heightDialog.addEventListener('cancel',e=>{e.preventDefault();closeHeight()});
 heightDialog.addEventListener('close',()=>{document.body.style.overflow=oldOverflow;settingsButton.focus({preventScroll:true})});
 heightDialog.addEventListener('click',e=>{if(e.target!==heightDialog)return;const r=heightDialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeHeight()});
 syncHeight();
 for(const id of ['ccncBoxHeight','ccncOpacity','modelPathWidth','bsdHeight'])document.getElementById(id+'Reset').onclick=()=>{
  const input=document.getElementById(id);input.value=input.defaultValue;input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
 };
 new ResizeObserver(()=>{measureStage();render()}).observe(layer.parentElement);
 video.addEventListener('loadedmetadata',()=>render());
 render();
})();
