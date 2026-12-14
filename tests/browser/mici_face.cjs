// The robot face over the video: the real WASM face on a transparent canvas, its switch, jumps, and its place among the HUD.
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
 return {hz:HZ,mono:MONO,t:0,samples};
}
function frame(i){
 const t=i/2,fcw=t>=FCW_FROM&&t<=FCW_TO;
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

async function open(browser,vp,data,preferences){
 const page=await browser.newPage({viewport:{width:vp.width,height:vp.height},timezoneId:'Asia/Seoul',isMobile:!!vp.mobile,hasTouch:!!vp.mobile,deviceScaleFactor:vp.scale||1});
 const errors=[],requested=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('console',m=>{if(/robot face/.test(m.text()))errors.push(m.text())});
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
const waitForFace=page=>page.waitForFunction(()=>!document.getElementById('miciFace').hidden);
const pixels=page=>page.evaluate(()=>{
 const c=document.getElementById('miciFace'),{data,width,height}=c.getContext('2d').getImageData(0,0,c.width,c.height);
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
async function assertClear(page,label){
 // The face glides to its new place.
 await settle(page);
 const boxes=await page.evaluate(()=>{
  const seen=q=>{
   const e=document.querySelector(q);if(!e)return null;
   const s=getComputedStyle(e),b=e.getBoundingClientRect();
   if(s.display==='none'||s.visibility==='hidden'||Number(s.opacity)===0||!b.width||!b.height)return null;
   return {left:b.left,right:b.right,top:b.top,bottom:b.bottom};
  };
  const others=['.video-title','#recordedTime','#videoFcw','#roadLimitHud','.ego-speed','#steeringStatus','#videoMap','#videoDriveHud','#videoGearRow','#videoEv','.video-tools','.video-fullscreen'];
  return {stage:seen('#videoStage'),face:seen('#miciFace'),others:Object.fromEntries(others.map(q=>[q,seen(q)]))};
 });
 const {stage,face,others}=boxes;
 assert(face,`${label}: the face is shown`);
 assert(face.left>=stage.left&&face.right<=stage.right&&face.top>=stage.top&&face.bottom<=stage.bottom,`${label}: inside the picture ${JSON.stringify(boxes)}`);
 for(const [name,b] of Object.entries(others))if(b)assert(!(face.left<b.right&&face.right>b.left&&face.top<b.bottom&&face.bottom>b.top),`${label}: overlaps ${name} ${JSON.stringify({face,b})}`);
 return boxes;
}

(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  for(const vp of [
   {name:'desktop-1440x810',width:1440,height:810},
   {name:'fold8-unfolded-820x900',width:820,height:900},
   {name:'fold8-cover-390x844',width:390,height:844,mobile:true,scale:3},
  ]){
   const {page,errors,requested}=await open(browser,vp,{...payload,faceSignals:faceSignals()});
   await waitForFace(page);
   assert(requested.some(p=>p==='/assets/mici_face.wasm'),`${vp.name}: the real module is loaded`);

   const picture=await pixels(page);
   assert.deepEqual(picture.corners,[0,0,0,0],`${vp.name}: transparent corners`);
   assert(picture.drawn>picture.width*picture.height*.01,`${vp.name}: the face is drawn ${JSON.stringify(picture)}`);
   assert(picture.drawn<picture.width*picture.height*.6,`${vp.name}: most of the canvas is clear ${JSON.stringify(picture)}`);
   assert.equal(picture.width,Math.round(picture.css[0]*(vp.scale||1)),`${vp.name}: sharp on a dense screen`);
   assert.deepEqual([picture.background,picture.border,picture.shadow,picture.filter],['rgba(0, 0, 0, 0)','0px','none','none'],`${vp.name}: no box, border or glow`);

   // Paused: the segment title is up and the face is under it.
   const paused=await assertClear(page,`${vp.name} paused`);
   assert(paused.others['.video-title']&&paused.others['#videoGearRow']&&paused.others['#roadLimitHud']&&paused.others['#recordedTime'],`${vp.name}: the HUD is up ${JSON.stringify(paused.others)}`);
   assert(paused.face.top>=paused.others['.video-title'].bottom,`${vp.name}: under the title`);
   await page.evaluate(()=>setTime(12));
   assert((await assertClear(page,`${vp.name} FCW`)).others['#videoFcw'],`${vp.name}: the FCW banner is up`);

   // Controls gone: up into the corner. Back: down again.
   const controls=idle=>page.evaluate(idle=>{document.getElementById('play').dataset.playing=String(idle);document.body.classList.toggle('hud-idle',idle)},idle);
   await page.evaluate(()=>setTime(4));await controls(true);await page.waitForTimeout(400);
   const idle=await assertClear(page,`${vp.name} idle`);
   assert.equal(idle.others['.video-title'],null,`${vp.name}: title faded`);
   assert(idle.face.top-idle.stage.top<=12.5&&idle.face.left-idle.stage.left<=12.5,`${vp.name}: in the corner ${JSON.stringify(idle.face)}`);
   await page.evaluate(()=>setTime(12));await assertClear(page,`${vp.name} idle FCW`);
   // The small map takes the top right.
   await page.evaluate(()=>{const m=document.getElementById('videoMap');document.getElementById('videoStage').classList.add('has-video-map');m.hidden=false;m.classList.remove('is-large','no-room');setTime(4)});
   assert((await assertClear(page,`${vp.name} idle map`)).others['#videoMap'],`${vp.name}: the map is up`);
   await controls(false);await page.waitForTimeout(400);
   await assertClear(page,`${vp.name} controls and map`);
   assert.deepEqual(errors,[],vp.name);
   await page.close();
  }

  const vp={width:1440,height:810},{page,errors}=await open(browser,vp,{...payload,faceSignals:faceSignals()});
  await waitForFace(page);await record(page);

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

  // Playing: one drawing per animation frame, and time never goes back.
  await page.evaluate(()=>setTime(.1));await takeCalls(page);
  const frames=await page.evaluate(async()=>{
   toggle();const from=t;let frames=0;
   await new Promise(resolve=>{const count=()=>{if(t>from)frames++;if(t>=from+1||frames>600)resolve();else requestAnimationFrame(count)};count()});
   pause();return frames;
  });
  calls=await takeCalls(page);steps=calls.filter(c=>c.name==='step');
  const drawn=calls.filter(c=>c.name==='render').length;
  assert(drawn>=frames*.8,`drawn ${drawn} times in ${frames} frames`);
  assert(steps.every((c,i)=>!i||c.now>steps[i-1].now),'playback steps forward only');
  assert.equal(calls.filter(c=>c.name==='restart').length,0);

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
  await page.close();

  const off=await open(browser,vp,{...payload,faceSignals:faceSignals()},saved);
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
  console.log('mici_face.cjs: real WASM face, transparency, jumps, playback, switch and 3 viewports passed');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
