// The robot face over the video: the real WASM face on a transparent canvas, its switch, jumps, and its place at the top centre.
const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {settleLayout:settle}=require('./browser-helpers.cjs');

const started=Date.parse('2026-12-13T08:24:18Z')/1000,HZ=20,MONO=1000,DURATION=16;
const FCW_FROM=11.5,FCW_TO=12.5;

function faceSignals(){
 const none={valid:false,track_id:0,side:0,d_rel:0,y_rel:0,v_rel:0,v_lat:0,from_radar_state:false};
 const samples=Array.from({length:DURATION*HZ},(_,i)=>({radar_frame:i+1}));
 Object.assign(samples[0],{car_seen:true,car_fresh:true,started:true,started_time:100,enabled:true,engageable:true,lat_active:true,long_active:true,
  gear:'Drive',v_ego:20,a_ego:0,set_kph:80,v_cruise:80,steering_deg:0,events:0,pass_obs:Array(8).fill(none),live_pose:null,yaw_rate:0});
 Object.assign(samples[FCW_FROM*HZ],{fcw:true,events:1});
 Object.assign(samples[FCW_TO*HZ],{fcw:false,events:0});
 // A steering-limit event (Events::STEER_SAT) from 8 s.
 Object.assign(samples[8*HZ],{events:8});
 Object.assign(samples[8.5*HZ],{events:0});
 // A request to steer by hand from 14 s.
 Object.assign(samples[14*HZ],{steer_required:true});
 Object.assign(samples[15*HZ],{steer_required:false});
 // Logs converted by 2.8.17 to 2.8.28 still carry alert text, which must not be shown.
 return {hz:HZ,mono:MONO,t:0,samples,prompts:[{start:5*HZ,end:6*HZ,title:'수동 조작',reason:'위치 오류'},
  {start:7*HZ,end:9*HZ,title:'조향 한계',reason:'핸들을 잡으세요',steerSat:true}]};
}
function frame(i,hz=2){
 const t=i/hz,fcw=t>=FCW_FROM&&t<=FCW_TO;
 return {
  t,id:i+1,egoSpeedKph:72,valid:true,gearShifter:'drive',gearStep:5,evModeActive:true,evModeValid:true,
  steering:{angle:-1.4,pressed:false,active:true,torque:.1,scale:1,color:[0,255,0],state:'active',lane:true,critical:false},
  position:[[0,0],[20,0]],lanes:[[[0,-3],[20,-3]],[[0,-1.8],[20,-1.8]],[[0,1.8],[20,1.8]],[[0,3],[20,3]]],
  laneY0:[-3,-1.8,1.8,3],lp:[.8,.9,.9,.8],edges:[[[0,-4],[20,-4]],[[0,4],[20,4]]],edgeY0:[-4,4],es:[.2,.2],
  leads:[],selected:null,radarTargets:[],liveTracks:[],liveTracksValid:false,liveTracksDeltaMs:null,
  ccncTargets:null,ccncRearTargets:null,ccncRoad:null,roadSignals:null,gap:2,gapTarget:null,cameraInfo:null,overlay:null,
  roadLimit:{limit:70,distM:320,camType:'fixed',source:'carrotNavi'},
  ...(fcw?{fcw:true,fcwAlert:{text1:'브레이크!',text2:'추돌 위험',type:'fcw',status:'critical'}}:{}),
 };
}
const video={duration:DURATION,frames:320,width:1928,height:1208,start:0};
const payload={
 route:'000004a7--ba686c151d / 구간 21',duration:DURATION,logStart:0,logEnd:DURATION,timelineStartedAt:started,
 video,videos:{front:video},defaultVideo:'front',warnings:[],counts:{modelV2:33},gearAvailable:true,evModeAvailable:true,
 fcwEvents:[{start:FCW_FROM,end:FCW_TO,ticks:2,alertText1:'브레이크!',alertText2:'추돌 위험',alertType:'fcw',alertStatus:'critical'}],
 frames:Array.from({length:DURATION*2+1},(_,i)=>frame(i)),
};

async function open(browser,vp,data,{preferences,onPage=false}={}){
 const page=await browser.newPage({viewport:{width:vp.width,height:vp.height},timezoneId:'Asia/Seoul',isMobile:!!vp.mobile,hasTouch:!!vp.mobile,deviceScaleFactor:vp.scale||1});
 const errors=[],requested=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('console',m=>{if(/robot face/.test(m.text()))errors.push(m.text())});
 // A browser whose workers cannot draw: the same player runs on the page, where the calls to the engine can be watched.
 if(onPage)await page.addInitScript(()=>{delete HTMLCanvasElement.prototype.transferControlToOffscreen});
 if(preferences)await page.addInitScript(p=>localStorage.setItem('roadviewer-display-preferences',p),preferences);
 await page.route('https://rv.test/**',route=>{
  const p=new URL(route.request().url()).pathname;
  requested.push(p);
  if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
  if(p==='/api/logs')return route.fulfill({json:{logs:[{id:'face-test',name:payload.route,status:'ready',uploaded:started,started_at:started}]}});
  if(p.endsWith('/telemetry'))return route.fulfill({json:{duration:DURATION,maxGap:1,streams:{}}});
  if(p.endsWith('/data'))return route.fulfill({json:data});
  if(p.endsWith('/video')){
   const body=fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
   if(!range)return route.fulfill({body,contentType:'video/mp4',headers:{'Accept-Ranges':'bytes'}});
   const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),body.length-1):body.length-1;
   return route.fulfill({status:206,body:body.subarray(start,end+1),contentType:'video/mp4',headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${body.length}`}});
  }
  const name=p.startsWith('/view/')?'index.html':p.replace('/assets/',''),type=name.split('.').pop();
  return route.fulfill({
   body:fs.readFileSync('roadviewer/app/web/'+name),
   contentType:{js:'application/javascript',css:'text/css',html:'text/html',png:'image/png',wasm:'application/wasm'}[type]||'image/svg+xml',
  });
 });
 await page.goto('https://rv.test/view/face-test/');
 await page.waitForFunction(()=>!document.getElementById('play').disabled);
 await settle(page);
 return {page,errors,requested};
}
// The worker draws a moment after the page asks: shown means its picture has arrived.
const waitForFace=page=>page.waitForFunction(()=>{
 const c=document.getElementById('miciFace');if(c.hidden||!c.width||!c.height)return false;
 const copy=new OffscreenCanvas(c.width,c.height).getContext('2d');copy.drawImage(c,0,0);
 return copy.getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v);
});
// The face's pixels, the same two looks apart: nothing is on its way any more.
const steadyPicture=async page=>{
 let last;
 for(let i=0;i<40;i++){
  const now=await page.evaluate(()=>{
   const c=document.getElementById('miciFace'),copy=new OffscreenCanvas(c.width,c.height).getContext('2d');copy.drawImage(c,0,0);
   return [c.width,c.height,...copy.getImageData(0,0,c.width,c.height).data].join();
  });
  if(now===last)return now;
  last=now;await page.waitForTimeout(150);
 }
 throw new Error('the face never settled');
};
const pixels=page=>page.evaluate(()=>{
 const c=document.getElementById('miciFace'),copy=new OffscreenCanvas(c.width,c.height).getContext('2d');copy.drawImage(c,0,0);
 const {data,width,height}=copy.getImageData(0,0,c.width,c.height);
 const alpha=(x,y)=>data[(y*width+x)*4+3];let drawn=0,opaqueBlack=0;
 for(let i=0;i<data.length;i+=4){if(data[i+3])drawn++;if(data[i+3]===255&&data[i]+data[i+1]+data[i+2]===0)opaqueBlack++}
 const style=getComputedStyle(c);
 return {width,height,css:[c.offsetWidth,c.offsetHeight],corners:[alpha(0,0),alpha(width-1,0),alpha(0,height-1),alpha(width-1,height-1)],drawn,opaqueBlack,
  background:style.backgroundColor,border:style.borderWidth,shadow:style.boxShadow,filter:style.filter};
});
// What the engine is asked to do. The page imported the same module, so its class is the one patched here.
const record=page=>page.evaluate(async()=>{
 const {library}=await globalThis.__rvMiciFace,calls=window.faceCalls=[];
 for(const name of ['step','restart','render']){
  const run=library.MiciFace.prototype[name];
  library.MiciFace.prototype[name]=function(...args){const result=run.apply(this,args);calls.push({name,now:name==='step'?args[0]:null,signals:name==='step'?{...args[1]}:null,result});return result};
 }
});
const takeCalls=page=>page.evaluate(()=>window.faceCalls.splice(0));
// At the top centre whatever else is there; only the collision banner, while it is at the top too, has the face right below it.
async function assertPlace(page,label){
 // The face glides to its new place.
 await settle(page);
 const boxes=await page.evaluate(()=>{
  const seen=q=>{
   const e=document.querySelector(q);if(!e)return null;
   const s=getComputedStyle(e),b=e.getBoundingClientRect();
   // The controls fade their glass and what is on it, not themselves (see assertFade).
   const glass=[e,...e.querySelectorAll('*')].filter(g=>g.matches('.glass,.app-title-button,.icon-button,.rv-choice-trigger')&&g.getClientRects().length);
   const faded=glass.length&&glass.every(g=>getComputedStyle(g).backgroundColor==='rgba(0, 0, 0, 0)'&&[...g.children].every(c=>getComputedStyle(c).opacity==='0'));
   if(s.display==='none'||s.visibility==='hidden'||Number(s.opacity)===0||faded||!b.width||!b.height)return null;
   return {left:b.left,right:b.right,top:b.top,bottom:b.bottom};
  };
  const others=['.video-title','#videoFcw','.video-hud','#roadLimitHud','.ego-speed','#steeringStatus','#videoMap','#videoDriveHud','#videoGearRow','#videoEv','.video-tools','.video-fullscreen'];
  return {stage:seen('#videoStage'),face:seen('#miciFace'),clock:seen('#recordedTime'),others:Object.fromEntries(others.map(q=>[q,seen(q)]))};
 });
 const {stage,face,clock,others}=boxes,fcw=others['#videoFcw'];
 assert(face,`${label}: the face is shown`);
 const apart=(a,b)=>a.right<=b.left||b.right<=a.left||a.bottom<=b.top||b.bottom<=a.top;
 if(clock){
  const title=others['.video-title'];
  if(title)assert(clock.top>=title.bottom&&clock.top-title.bottom<=8&&clock.left-stage.left<=14,`${label}: the clock is right below the title ${JSON.stringify(boxes)}`);
  else assert(clock.left-stage.left<=14&&clock.top-stage.top<=10,`${label}: the clock is in the top left corner ${JSON.stringify(boxes)}`);
  assert(apart(clock,face)&&(!fcw||apart(clock,fcw)),`${label}: the clock is clear of the face and the banner ${JSON.stringify(boxes)}`);
 }
 assert(face.left>=stage.left&&face.right<=stage.right&&face.top>=stage.top&&face.bottom<=stage.bottom,`${label}: inside the picture ${JSON.stringify(boxes)}`);
 const centre=b=>(b.left+b.right)/2;
 assert(Math.abs(centre(face)-centre(stage))<=2,`${label}: centred, stage ${centre(stage)} face ${centre(face)}`);
 if(fcw)assert(face.top>=fcw.bottom||face.bottom<=fcw.top,`${label}: clear of the banner ${JSON.stringify({face,fcw})}`);
 if(fcw&&fcw.top-stage.top<(stage.bottom-stage.top)/2)assert(face.top-fcw.bottom<=5,`${label}: right below the banner ${JSON.stringify({face,fcw})}`);
 else assert(face.top-stage.top>=7.5&&face.top-stage.top<=10.5,`${label}: at the top edge ${JSON.stringify(boxes)}`);
 return boxes;
}

// The controls fade in and out over the face, and the clock slides out from behind the title to right below it and back.
// Each frame of either fade: the title and the face stay put, the clock only moves up or down between its two places, the
// title stays in front of both, and its glass keeps blurring what is behind it. An opacity below 1 on the glass or around it turns
// Chromium's backdrop blur off, so the clock showed sharp through the title for the whole fade and snapped behind the blur
// at its end: the controls seemed to jump back when they appeared.
async function assertFade(page,label){
 const look=()=>page.evaluate(()=>{
  // Inside the picture: the page around it slides as the bar above folds away.
  const q=s=>document.querySelector(s),o=q('#videoStage').getBoundingClientRect(),box=s=>{const b=(typeof s==='string'?q(s):s).getBoundingClientRect();return {x:b.left-o.left,y:b.top-o.top,w:b.width,h:b.height}};
  const clock=box('#recordedTime'),cover=g=>Math.max(0,Math.min(g.x+g.w,clock.x+clock.w)-Math.max(g.x,clock.x))*Math.max(0,Math.min(g.y+g.h,clock.y+clock.h)-Math.max(g.y,clock.y));
  const glass=[...document.querySelectorAll('.video-title :is(.app-title-button,.icon-button)')].filter(g=>g.getClientRects().length);
  const blurCut=glass.some(g=>{for(let e=g;e!==q('#videoStage');e=e.parentElement){const s=getComputedStyle(e);if(s.opacity!=='1'||s.filter!=='none'||(s.maskImage||'none')!=='none'||(s.clipPath||'none')!=='none')return true}return false});
  const top=glass.map(g=>[cover(box(g)),g]).sort((a,b)=>b[0]-a[0])[0];
  const z=s=>Number(getComputedStyle(q(s)).zIndex);
  return {title:box('.video-title'),clock,face:box('#miciFace'),z:{title:z('.video-title'),clock:z('#recordedTime'),face:z('#miciFace')},
   blurCut,blur:glass.map(g=>getComputedStyle(g).backdropFilter),cover:top[0]};
 });
 const before=await look();
 assert.equal(before.cover,0,`${label}: the title is clear of the clock ${JSON.stringify(before)}`);
 assert(before.clock.y>=before.title.y+before.title.h,`${label}: the clock is below the title ${JSON.stringify(before)}`);
 for(const idle of [true,false]){
  const way=idle?'out':'in';
  const count=await page.evaluate(idle=>{
   document.getElementById('play').dataset.playing=String(idle);document.body.classList.toggle('hud-idle',idle);
   window.fade=document.getAnimations().filter(a=>a instanceof CSSTransition);
   for(const a of window.fade)a.pause();
   return window.fade.length;
  },idle);
  assert(count>0,`${label} ${way}: the controls fade`);
  let lastY=null;
  for(const p of [0,.25,.5,.75,1]){
   await page.evaluate(p=>{for(const a of window.fade)a.currentTime=p*a.effect.getComputedTiming().duration},p);
   const now=await look(),at=`${label} fade ${way} ${p*100}%`;
   for(const k of ['title','face'])assert.deepEqual(now[k],before[k],`${at}: the ${k} stays put`);
   assert.equal(now.clock.x,before.clock.x,`${at}: the clock moves straight up or down`);
   if(lastY!==null)assert(idle?now.clock.y<=lastY:now.clock.y>=lastY,`${at}: the clock moves one way ${lastY} ${now.clock.y}`);
   lastY=now.clock.y;
   if(p===1)assert(idle?Math.abs(now.clock.y-8)<1&&now.cover>=64:Math.abs(now.clock.y-before.clock.y)<.1,`${at}: the clock arrives ${JSON.stringify(now)}`);
   assert(now.z.title>now.z.clock&&now.z.title>now.z.face,`${at}: the title is in front of the clock and the face ${JSON.stringify(now.z)}`);
   assert.equal(now.blurCut,false,`${at}: nothing on or around the title's glass cuts its blur off`);
   assert(now.blur.every(b=>b!=='none'),`${at}: the glass blurs ${now.blur}`);
  }
  await page.evaluate(()=>{for(const a of window.fade)a.finish();delete window.fade});
 }
 assert.deepEqual(await look(),before,`${label}: back where it was`);
}

(async()=>{
 const browser=require('./browser-helpers.cjs').keepControls(await chromium.launch({headless:true}));
 try{
  for(const vp of [
   {name:'desktop-1440x810',width:1440,height:810},
   {name:'fold8-unfolded-820x900',width:820,height:900},
   {name:'fold8-cover-390x844',width:390,height:844,mobile:true,scale:3},
  ]){
   const {page,errors,requested}=await open(browser,vp,{...payload,faceSignals:faceSignals()});
   await waitForFace(page);
   assert(requested.some(p=>p==='/assets/mici_face.wasm'),`${vp.name}: the real module is loaded`);

   assert(page.workers().some(w=>w.url().includes('/assets/mici-face-player.js')),`${vp.name}: drawn off the page's thread`);

   const picture=await pixels(page);
   assert.deepEqual(picture.corners,[0,0,0,0],`${vp.name}: transparent corners`);
   assert(picture.drawn>picture.width*picture.height*.01,`${vp.name}: the face is drawn ${JSON.stringify(picture)}`);
   assert(picture.drawn<picture.width*picture.height*.6,`${vp.name}: most of the canvas is clear ${JSON.stringify(picture)}`);
   assert.equal(picture.width,Math.round(picture.css[0]*(vp.scale||1)),`${vp.name}: sharp on a dense screen`);
   assert.deepEqual([picture.background,picture.border,picture.shadow,picture.filter],['rgba(0, 0, 0, 0)','0px','none','none'],`${vp.name}: no box, border or glow`);

   // Paused: the title, the clock and a speed-limit sign are up, and the face stays at the top.
   const paused=await assertPlace(page,`${vp.name} paused`);
   assert(paused.others['.video-title']&&paused.others['#videoGearRow']&&paused.others['#roadLimitHud']&&paused.clock,`${vp.name}: the HUD is up ${JSON.stringify(paused.others)}`);
   await assertFade(page,vp.name);
   for(const at of [4,5,5.5,7.5,8.3]){
    await page.evaluate(at=>setTime(at),at);await settle(page);
    assert.equal(await page.locator('#miciPrompt').count(),0,`${vp.name} ${at} s: no alert text panel`);
    const text=await page.locator('#videoStage').textContent();
    for(const alert of ['수동 조작','위치 오류','조향 한계','핸들을 잡으세요'])assert(!text.includes(alert),`${vp.name} ${at} s: "${alert}" is not shown`);
    assert(await page.locator('#miciFace').isVisible(),`${vp.name} ${at} s: the face stays up`);
   }
   await page.evaluate(()=>setTime(12));
   assert((await assertPlace(page,`${vp.name} FCW`)).others['#videoFcw'],`${vp.name}: the FCW banner is up`);

   // Controls gone and back: the same place.
   const controls=idle=>page.evaluate(idle=>{document.getElementById('play').dataset.playing=String(idle);document.body.classList.toggle('hud-idle',idle)},idle);
   await page.evaluate(()=>setTime(4));await controls(true);await page.waitForTimeout(400);
   const idle=await assertPlace(page,`${vp.name} idle`);
   assert.equal(idle.others['.video-title'],null,`${vp.name}: title faded`);
   await page.evaluate(()=>setTime(12));await assertPlace(page,`${vp.name} idle FCW`);
   // The small map takes the top right.
   await page.evaluate(()=>{const m=document.getElementById('videoMap');document.getElementById('videoStage').classList.add('has-video-map');m.hidden=false;m.classList.remove('is-large','no-room');setTime(4)});
   const mapped=await assertPlace(page,`${vp.name} idle map`);
   assert(mapped.others['#videoMap'],`${vp.name}: the map is up`);
   await page.evaluate(()=>setTime(12));
   assert((await assertPlace(page,`${vp.name} idle map FCW`)).others['#videoFcw'],`${vp.name}: the banner is up beside the map`);
   await page.evaluate(()=>setTime(4));
   await controls(false);await page.waitForTimeout(400);
   // The map's box fades out but reaches the middle of a phone's picture: it once pushed the face down onto the lane.
   const full=await assertPlace(page,`${vp.name} controls, map and sign`);
   assert(full.others['#videoMap']&&full.others['#roadLimitHud'],`${vp.name}: map and sign are up`);
   assert(full.face.top-full.stage.top<=24,`${vp.name}: not pushed down by the map or the sign ${JSON.stringify(full)}`);
   console.log(`${vp.name} map+sign: face top ${full.face.top-full.stage.top}px, centre ${(full.face.left+full.face.right)/2-full.stage.left} of ${full.stage.right-full.stage.left}px, stage height ${full.stage.bottom-full.stage.top}px`);
   assert.deepEqual(errors,[],vp.name);
   await page.close();
  }

  const vp={width:1440,height:810},{page,errors}=await open(browser,vp,{...payload,faceSignals:faceSignals()},{onPage:true});
  await waitForFace(page);await record(page);assert.equal(page.workers().length,0);

  // A jump starts over and runs the ten seconds before it, in order, up to the new time.
  await page.evaluate(()=>setTime(12));
  let calls=await takeCalls(page),steps=calls.filter(c=>c.name==='step');
  assert.equal(calls[0].name,'restart');
  assert.equal(calls.filter(c=>c.name==='restart').length,1);
  assert.equal(calls.filter(c=>c.name==='render').length,1,'only the target is drawn');
  assert(steps.length>=200&&steps.length<=202,`ten seconds of samples, got ${steps.length}`);
  assert(steps.every((c,i)=>!i||c.now>steps[i-1].now),'in order');
  assert(Math.abs(steps[0].now-(MONO+2))<.051&&Math.abs(steps.at(-1).now-(MONO+12))<1e-6,'from 2 s to 12 s');
  assert.equal(steps.at(-1).signals.fcw,true);assert.equal(steps.at(-1).signals.v_ego,20,'unchanged fields are held');
  const jumped=steps.at(-1).result;
  // Played there instead, the scene is the same.
  await page.evaluate(()=>{setTime(3);for(let time=3.05;time<12;time+=.05)setTime(time);setTime(12)});
  calls=await takeCalls(page);
  assert.equal(calls.filter(c=>c.name==='restart').length,1,'continuous time does not start over');
  assert.equal(calls.filter(c=>c.name==='step').at(-1).result,jumped,'a jump shows the scene playback shows');
  await page.evaluate(()=>setTime(5));
  calls=await takeCalls(page);steps=calls.filter(c=>c.name==='step');
  assert.equal(calls[0].name,'restart','back in time starts over');
  assert.notEqual(steps.at(-1).result,jumped,'no collision warning at 5 s');
  // Before ten seconds of log exist, its first state stands in, so no greeting plays mid-drive.
  assert(Math.abs(steps[0].now-(MONO-5))<.051,`got ${steps[0].now}`);

  // A request to steer by hand is Scene::Hands (37) with an amber wheel, and only while it lasts.
  // The wheel's brightness pulses, so its hue is what counts.
  const amber=()=>page.evaluate(()=>{
   const c=document.getElementById('miciFace'),{data}=c.getContext('2d').getImageData(0,0,c.width,c.height);let n=0;
   for(let i=0;i<data.length;i+=4)if(data[i+3]>200&&data[i]>120&&data[i+1]>.75*data[i]&&data[i+2]<.4*data[i])n++;
   return n;
  });
  const wheel=[];
  for(const at of [13.9,14.9,15.9]){
   await page.evaluate(at=>setTime(at),at);
   const last=(await takeCalls(page)).filter(c=>c.name==='step').at(-1);
   wheel.push({at,scene:last.result,amber:await amber()});
  }
  console.log('steer_required',JSON.stringify(wheel));
  assert.deepEqual(wheel.map(w=>w.scene===37),[false,true,false],JSON.stringify(wheel));
  assert(wheel[1].amber>wheel[0].amber+100,`the wheel is amber ${JSON.stringify(wheel)}`);

  // Playing on desktop (pointer: fine): unthrottled (one drawing per animation frame), and time never goes back.
  await page.evaluate(()=>setTime(.1));await takeCalls(page);
  const frames=await page.evaluate(async()=>{
   toggle();const from=t;let frames=0;
   await new Promise(resolve=>{const count=()=>{if(t>from)frames++;if(t>=from+1||frames>600)resolve();else requestAnimationFrame(count)};count()});
   pause();return frames;
  });
  calls=await takeCalls(page);steps=calls.filter(c=>c.name==='step');
  const drawn=calls.filter(c=>c.name==='render').length;
  assert(drawn>=frames*.8,`desktop unthrottled playback: drawn ${drawn} times in ${frames} frames`);
  assert(steps.every((c,i)=>!i||c.now>steps[i-1].now),'playback steps forward only');
  assert.equal(calls.filter(c=>c.name==='restart').length,0);

  // Mobile/tablet (pointer: coarse): 30 Hz throttle during continuous playback, and pause/end/toggle/track-swap flush immediately.
  const mobileVp={width:390,height:844,mobile:true,scale:3};
  const mobile=await open(browser,mobileVp,{...payload,faceSignals:faceSignals()},{onPage:true});
  await waitForFace(mobile.page);await record(mobile.page);
  await mobile.page.evaluate(()=>setTime(.1));await takeCalls(mobile.page);
  const playRun=await mobile.page.evaluate(async()=>{
   toggle();const from=t,started=performance.now();let frames=0;
   await new Promise(resolve=>{const count=()=>{if(t>from)frames++;if(t>=from+1||frames>600)resolve();else requestAnimationFrame(count)};count()});
   const elapsedMs=performance.now()-started;
   pause();return {frames,elapsedMs,pausedAt:t,coarse:matchMedia('(pointer:coarse)').matches};
  });
  assert.equal(playRun.coarse,true,'mobile context matches pointer:coarse');
  let mCalls=await takeCalls(mobile.page),mSteps=mCalls.filter(c=>c.name==='step');
  const mDrawn=mCalls.filter(c=>c.name==='render').length;
  const maxAllowed=Math.ceil(playRun.elapsedMs/32.3)+2;
  assert(mDrawn>0&&mDrawn<=maxAllowed,`mobile 30 Hz throttle: drawn ${mDrawn} times in ${playRun.frames} frames (${Math.round(playRun.elapsedMs)} ms, max ${maxAllowed})`);
  assert(mDrawn>=Math.min(playRun.frames*.8,Math.max(8,Math.floor(playRun.elapsedMs/55))),`mobile drawn ${mDrawn} times in ${playRun.frames} frames (${Math.round(playRun.elapsedMs)} ms)`);
  assert(mSteps.every((c,i)=>!i||c.now>mSteps[i-1].now),'mobile playback steps forward only');
  assert.equal(mCalls.filter(c=>c.name==='restart').length,0);
  assert(Math.abs(mSteps.at(-1).now-(MONO+playRun.pausedAt))<.051,`mobile pause flushes latest face sample (${mSteps.at(-1).now} vs ${MONO+playRun.pausedAt})`);

  const flushes=await mobile.page.evaluate(DURATION=>{
   const lastStep=()=>{const s=window.faceCalls.filter(c=>c.name==='step');return s.length?s.at(-1).now:null};
   const lastRenders=()=>window.faceCalls.filter(c=>c.name==='render').length;
   // 1) Pause within 33 ms of a render after a lazy playback tick.
   setTime(2);toggle();window.faceCalls.length=0;
   setTime(2.05,false,true);const beforePauseRenders=lastRenders();
   setTime(2.08,false,true);const midPauseRenders=lastRenders();
   pause();
   const pauseNow=lastStep(),pauseRenders=lastRenders();
   // 2) End of log within 33 ms of a render.
   setTime(DURATION-.05);toggle();window.faceCalls.length=0;
   setTime(DURATION-.02,false,true);
   setTime(DURATION,false,true);
   const endNow=lastStep();
   // 3) Toggle off/on within 33 ms.
   setTime(4);window.faceCalls.length=0;
   const box=document.getElementById('miciFaceShow');
   box.checked=false;box.dispatchEvent(new Event('change'));
   setTime(4.1,false,true);
   box.checked=true;box.dispatchEvent(new Event('change'));
   const toggleNow=lastStep();
   // 4) Track/data replacement within 33 ms.
   setTime(6);window.faceCalls.length=0;
   data={...data,faceSignals:{...data.faceSignals}};
   setTime(6.05,false,true);
   const swapNow=lastStep();
   return {beforePauseRenders,midPauseRenders,pauseRenders,pauseNow,endNow,toggleNow,swapNow};
  },DURATION);
  assert(flushes.pauseRenders>flushes.midPauseRenders||Math.abs(flushes.pauseNow-(MONO+2.08))<1e-4,`pause flushes throttled tick: ${JSON.stringify(flushes)}`);
  assert(Math.abs(flushes.pauseNow-(MONO+2.08))<1e-4,`pause final time matches: ${JSON.stringify(flushes)}`);
  assert(Math.abs(flushes.endNow-(MONO+DURATION))<1e-4,`end-of-log final time matches: ${JSON.stringify(flushes)}`);
  assert(Math.abs(flushes.toggleNow-(MONO+4.1))<1e-4,`toggle re-show flushes immediately: ${JSON.stringify(flushes)}`);
  assert(Math.abs(flushes.swapNow-(MONO+6.05))<1e-4,`track replacement flushes immediately: ${JSON.stringify(flushes)}`);
  assert.deepEqual(mobile.errors,[]);await mobile.page.close();

  // The switch, and what it keeps.
  await page.locator('#overlayHeightSettings').click();
  await page.locator('#miciFaceShow').uncheck();
  assert.equal(await page.locator('#miciFace').isHidden(),true,'switched off');
  await page.evaluate(()=>setTime(6));
  await takeCalls(page);await page.evaluate(()=>setTime(7));
  assert.deepEqual(await takeCalls(page),[],'nothing runs while it is off');
  const saved=await page.evaluate(()=>localStorage.getItem('roadviewer-display-preferences'));
  assert.equal(JSON.parse(saved).checks.miciFaceShow,false);
  await page.locator('#miciFaceShow').check();
  await waitForFace(page);
  assert((await pixels(page)).drawn>0,'drawn again at once');
  assert.deepEqual(errors,[]);

  // The worker shows the very same pictures, through jumps either way, the switch, and playing.
  const worker=await open(browser,vp,{...payload,frames:Array.from({length:DURATION*HZ+1},(_,i)=>frame(i,HZ)),faceSignals:faceSignals()});
  await waitForFace(worker.page);
  const pictures=new Set;
  for(const time of [12,5,12,3.33,9,12.2]){
   await page.evaluate(time=>setTime(time),time);await worker.page.evaluate(time=>setTime(time),time);
   const picture=await steadyPicture(worker.page);pictures.add(picture);
   assert(picture===await steadyPicture(page),`the worker and the page draw the same face at ${time} s`);
  }
  assert(pictures.size>=4,'the face changes with the log');
  await worker.page.evaluate(()=>{const show=document.getElementById('miciFaceShow');show.click();setTime(4);show.click()});
  await page.evaluate(()=>setTime(4));
  assert(await steadyPicture(worker.page)===await steadyPicture(page),'switched back on, it shows the new time');
  const playing=await worker.page.evaluate(async()=>{
   const face=document.getElementById('miciFace'),copy=new OffscreenCanvas(face.width,face.height).getContext('2d',{willReadFrequently:true});
   let styles=0;const watch=new MutationObserver(records=>styles+=records.length);
   for(const id of ['videoFcw','videoDriveHud','videoMap'])watch.observe(document.getElementById(id),{attributes:true,attributeFilter:['hidden','class','style']});
   setTime(5);toggle();const from=t,seen=new Set;let frames=0;
   await new Promise(resolve=>{const look=()=>{
    if(t>from){frames++;copy.clearRect(0,0,face.width,face.height);copy.drawImage(face,0,0);let sum=0;const {data}=copy.getImageData(0,0,face.width,face.height);for(let i=0;i<data.length;i+=4)sum=(sum*31+data[i]+data[i+3]*7)|0;seen.add(sum)}
    if(t>=from+1||frames>600)resolve();else requestAnimationFrame(look)};look()});
   pause();watch.disconnect();return {frames,styles,seen:seen.size};
  });
  assert(playing.seen>=5,`the worker's face moves while playing ${JSON.stringify(playing)}`);
  assert(playing.styles<HZ/2,`what surrounds the face is not rewritten with every sample, each write lays the page out again ${JSON.stringify(playing)}`);
  assert.deepEqual(worker.errors,[]);await worker.page.close();
  await page.close();

  const off=await open(browser,vp,{...payload,faceSignals:faceSignals()},{preferences:saved});
  assert.equal(await off.page.locator('#miciFaceShow').isChecked(),false,'the choice is kept');
  assert.equal(await off.page.locator('#miciFace').isHidden(),true);
  assert(!off.requested.includes('/assets/mici_face.wasm'),'not fetched while off');
  assert.deepEqual(off.errors,[]);await off.page.close();

  // A log converted before the face existed.
  const old=await open(browser,vp,payload);
  await old.page.evaluate(()=>{setTime(5);setTime(12)});await settle(old.page);
  assert.equal(await old.page.locator('#miciFace').isHidden(),true,'no inputs, no face');
  assert(!old.requested.includes('/assets/mici_face.wasm'),'nothing to fetch');
  assert.deepEqual(old.errors,[]);await old.page.close();
  console.log('mici_face.cjs: real WASM face, transparency, jumps, playback, worker, switch and 3 viewports passed');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
