const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
// Dialog, sheet and view transitions animate; measure geometry once they have settled.
const {settleLayout:settle}=require('./browser-helpers.cjs');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:1000},hasTouch:true}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));let reads=0,fail=false;
  const times=Array.from({length:201},(_,i)=>i/100),numeric=fn=>times.map((t,i)=>i>=30&&i<60?null:fn(t,i));
  const telemetry={duration:2,maxGap:.15,streams:{carState:{times,values:{speed:numeric(t=>72+Math.sin(t*8)),clusterSpeed:numeric(()=>73),cruiseSpeed:numeric(()=>80),acceleration:numeric(t=>Math.sin(t*6)),gas:numeric(()=>10),brake:numeric(()=>0),steeringAngle:numeric(t=>Math.sin(t*4)*8),steeringRate:numeric(t=>Math.cos(t*4)*32),driverTorque:numeric(()=>.2),epsTorque:numeric(()=>.1),rpm:numeric(()=>1500),steeringPressed:times.map((t,i)=>i===11),gasPressed:times.map(()=>true),brakePressed:times.map(()=>false),regenBraking:times.map(()=>false),standstill:times.map(()=>false),parkingBrake:times.map(()=>false),brakeHoldActive:times.map(()=>false)}},carControl:{times,values:{latActive:times.map(()=>true),longActive:times.map(t=>!(t>=1.2-1e-9&&t<1.6-1e-9)),targetAcceleration:numeric(()=>.2),targetAngle:numeric(()=>2),commandTorque:numeric(()=>.1)}},carOutput:{times,values:{outputTorque:numeric(()=>.1)}}}};
  Object.assign(telemetry.streams.carControl.values,{enabled:times.map(()=>true),plannedAcceleration:numeric(()=>.3),jerk:numeric(()=>.4),accelRequested:times.map(()=>false),decelRequested:times.map(()=>true),long_off:times.map(()=>false),long_pid:times.map(()=>true),long_stopping:times.map(()=>false),long_starting:times.map(()=>false),commandCurvature:numeric(()=>.00123)});
  Object.assign(telemetry.streams.carOutput.values,{outputGas:numeric(()=>25),outputBrake:numeric(()=>40),outputAcceleration:numeric(()=>-.5)});
  telemetry.streams.controlsState={times,values:{desiredAngle:numeric(()=>3),actualCurvature:numeric(()=>.0012),desiredCurvature:numeric(()=>.0013),actualLateralAccel:numeric(()=>.8),desiredLateralAccel:numeric(()=>1.2)}};
  telemetry.streams.ccnc={times,values:Object.fromEntries(['LF','FF','RF'].flatMap((slot,i)=>[[slot+'Visible',times.map(()=>i===1)],[slot+'Distance',times.map(()=>i===1?9.25:null)],[slot+'Lateral',times.map(()=>i===1?-1.873:null)]]))};
  telemetry.streams.carControl.values.targetAngle=times.map(()=>null); // Older controller angle fallback.
  const data={route:'Telemetry test',key:'telemetry-v1',duration:2,logStart:0,logEnd:2,warnings:[],video:{start:0,duration:2},frames:Array.from({length:41},(_,i)=>({t:i/20,id:i,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[],liveTracksValid:false}))};
  // 앞차 거리 comes from the frames: the selected lead, the cluster TARGET (not shown for target 0) and the planned gap.
  for(const frame of data.frames)Object.assign(frame,{selected:{x:12.34,y:0,radar:true},ccncRoad:{target:frame.id<20?1:0,distance:12.3},gapTarget:9.5});
  for(const frame of data.frames)frame.ccncTargets=[
   {slot:'LF',displayY:-.7,yRel:3.2},{slot:'FF',displayY:-.5,yRel:-1.873},{slot:'RF',displayY:.8,yRel:-2.6}
  ];
  await page.route('https://rv.test/**',route=>{
   const p=new URL(route.request().url()).pathname;
   if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
   if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
   if(p.endsWith('/telemetry')){reads++;return route.fulfill(fail?{status:404,json:{error:'차량 정보가 없습니다. 재생성해 주세요.'}}:{json:telemetry})}
   if(p.endsWith('/data'))return route.fulfill({json:data});
   if(p.endsWith('/video')){
    const body=fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
    if(range){const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),body.length-1):body.length-1;return route.fulfill({status:206,body:body.subarray(start,end+1),contentType:'video/mp4',headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${body.length}`}})}
    return route.fulfill({body,contentType:'video/mp4',headers:{'Accept-Ranges':'bytes'}});
   }
   const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
   return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.png')?'image/png':'image/svg+xml'});
  });
  await page.goto('https://rv.test/view/one/');await page.waitForFunction(()=>!document.getElementById('play').disabled);
  // Vehicle data loads once in the background after the replay is ready (the event track under the video needs it),
  // whichever tab is open; the 차량 정보 tab then reuses it.
  await page.waitForFunction(()=>document.querySelector('#eventTrack .event-engaged'));assert.equal(reads,1,'loaded once for the event track');
  // The overlay's longitudinal control state and when it last switched (off 1.2-1.6 s here).
  {const state=await page.evaluate(()=>[0,1,1.45,1.75,2.5].map(t=>{const v=window.rvControlState(t);return v&&{on:v.on,at:v.at===null?null:Math.round(v.at*100)/100}}));
   assert.deepEqual(state,[{on:true,at:null},{on:true,at:null},{on:false,at:1.2},{on:true,at:1.6},null],'control state with its last switch, unknown past the data')}
  assert.equal(await page.locator('#roadTab').getAttribute('aria-selected'),'true');
  assert.match(await page.locator('#eventTrack').getAttribute('aria-label'),/^자동 제어 100% · 운전자 개입 1회$/,'engaged share and debounced takeovers (steering, gas while engaged)');
  assert.equal(await page.locator('#eventTrack .event-engaged').evaluate(e=>e.style.left),'0%');
  await page.locator('#telemetryTab').click();await settle(page);await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));assert.equal(reads,1,'the tab reuses the background data');assert(await page.locator('#roadView').isHidden());assert(await page.locator('#video').isVisible());
  assert.equal(await page.locator('.telemetry-chart').count(),7,'speed, lead distance and the other default graphs');
  await page.evaluate(()=>setTime(.11));assert((await page.locator('#telemetrySummary strong').last().textContent()).includes('개입'),'10ms intervention must be visible between model frames');
  await page.evaluate(()=>setTime(.45));assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—');
  assert(await page.locator('[data-graph="speed"] canvas').evaluate(c=>{const x=Math.round(48+.45/2*(c.width-56)),d=c.getContext('2d').getImageData(x,8,1,80).data;for(let i=0;i<d.length;i+=4)if(d[i]===87&&d[i+1]===217&&d[i+2]===176)return false;return true}),'invalid samples must leave a gap');
  await page.evaluate(()=>setTime(.1));
  const canvas=page.locator('[data-graph="speed"] canvas'),box=await canvas.boundingBox();
  await page.mouse.click(box.x+48+.5*(box.width-56),box.y+45);
  assert(Math.abs(await page.evaluate(()=>t)-1)<.02);assert.equal(await page.evaluate(()=>playing),false);
  await page.evaluate(()=>{setTime(.1);toggle()});
  await page.mouse.move(box.x+48+.25*(box.width-56),box.y+45);await page.mouse.down();await page.mouse.move(box.x+48+.4*(box.width-56),box.y+45,{steps:4});await page.mouse.up();
  assert.equal(await page.evaluate(()=>playing),true);assert(Math.abs(await page.evaluate(()=>t)-.8)<.06);await page.evaluate(()=>pause());
  assert(await page.evaluate(()=>document.activeElement===document.body),'a clicked chart keeps no focus');
  // Control the animation clock to verify intermediate ranges and retargeting without timing races.
  await page.evaluate(()=>{
   pause();setTime(1);const now=performance.now.bind(performance);let clock=now();
   Object.defineProperty(performance,'now',{configurable:true,value:()=>clock});
   const range=()=>document.getElementById('graphTime').textContent.split(' · ')[1];
   const click=id=>document.getElementById(id).click();
   try{
    click('graphZoomIn');if(range()!=='0.0–2.0s')throw Error('zoom must begin at the displayed range');
    clock+=120;renderTelemetry();if(range()==='0.0–2.0s'||range()==='0.5–1.5s')throw Error('zoom must render an intermediate range');
    const before=range();click('graphZoomIn');if(range()!==before)throw Error('repeated zoom must not jump');
    clock+=240;renderTelemetry();if(range()!=='0.8–1.3s')throw Error('repeated clicks must accumulate target zoom');
    click('graphZoomOut');clock+=240;renderTelemetry();if(range()!=='0.5–1.5s')throw Error('zoom out must reach target');
    click('graphReset');clock+=120;renderTelemetry();if(range()==='0.0–2.0s'||range()==='0.5–1.5s')throw Error('reset must animate');
    clock+=120;renderTelemetry();if(range()!=='0.0–2.0s')throw Error('reset must reach full duration');
    if(t!==1||playing)throw Error('zoom must not seek or start playback');
   }finally{delete performance.now}
  });
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(()=>document.getElementById('graphZoomIn').click());
  assert((await page.locator('#graphTime').textContent()).includes('0.5–1.5'),'reduced motion zoom is immediate');
  await page.evaluate(()=>document.getElementById('graphReset').click());
  assert((await page.locator('#graphTime').textContent()).includes('0.0–2.0'),'reduced motion reset is immediate');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.locator('#graphZoomIn').click();
  // Advance the same clock used by the zoom renderer; rounded axis labels alone
  // can match the final range while the motion is still running.
  await page.evaluate(()=>{
   const finished=performance.now()+240;
   Object.defineProperty(performance,'now',{configurable:true,value:()=>finished});
   try{renderTelemetry()}finally{delete performance.now}
  });
  const displayedRange=async()=>(await page.locator('#graphTime').textContent()).split(' · ')[1];
  const centered=async()=>assert(await canvas.evaluate(c=>Math.abs(c.parentElement.querySelector('.telemetry-cursor').getBoundingClientRect().left-c.parentElement.getBoundingClientRect().left-(48+(c.getBoundingClientRect().width-56)/2))<2),'zoomed playhead should be centered');
  await page.evaluate(()=>setTime(.7));assert.equal(await displayedRange(),'0.2–1.2s');await centered();
  await page.evaluate(()=>toggle());await page.waitForFunction(()=>t>.85);await page.evaluate(()=>pause());await centered();assert.notEqual(await displayedRange(),'0.2–1.2s','range should follow during playback before the playhead reaches an edge');
  for(const play of [false,true]){
   await page.evaluate(play=>{pause();setTime(1);if(play)toggle()},play);
   const zoomBox=await canvas.boundingBox(),x=f=>zoomBox.x+48+f*(zoomBox.width-56),y=zoomBox.y+45;
   await page.mouse.move(x(.3),y);await page.mouse.down();const frozen=await displayedRange();
   await page.mouse.move(x(.7),y,{steps:4});assert.equal(await displayedRange(),frozen,'dragging must freeze the time axis');
   await page.mouse.up();await centered();assert.notEqual(await displayedRange(),frozen,'release should recenter the selected time');assert.equal(await page.evaluate(()=>playing),play);await page.evaluate(()=>pause());
  }
  await page.evaluate(()=>setTime(.1));assert.equal(await displayedRange(),'0.0–1.0s');
  await page.evaluate(()=>setTime(1.9));assert.equal(await displayedRange(),'1.0–2.0s');
  await page.locator('#graphReset').click();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('0.0–2.0'));
  await page.locator('#chooseGraphs').click();assert(await page.locator('#graphDialog').isVisible());assert.equal(await page.locator('#graphOptions input').count(),25);
  for(const input of await page.locator('#graphOptions input').all())await input.check();
  await page.locator('#graphDialog').evaluate(e=>e.scrollTop=0);
  const graphOrder=()=>page.locator('.graph-option input').evaluateAll(es=>es.map(e=>e.value));
  const grab=await page.locator('[data-graph="speed"] .graph-handle').boundingBox(),drop=await page.locator('[data-graph="accelPlan"].graph-option').boundingBox();
  await page.mouse.move(grab.x+grab.width/2,grab.y+grab.height/2);await page.mouse.down();await page.mouse.move(grab.x+grab.width/2,drop.y+drop.height/2,{steps:5});
  const floating=await page.locator('.graph-dragging .graph-handle').boundingBox();assert(Math.abs(floating.y+floating.height/2-(drop.y+drop.height/2))<2,'dragged row should follow the grabbed point');
  assert.equal(await page.locator('.graph-placeholder').count(),1);assert.equal(await page.locator('.graph-dragging').getAttribute('data-graph'),'speed');
  await page.mouse.up();assert.equal(await page.locator('.graph-placeholder').count(),0);assert.equal(await page.locator('.graph-dragging').count(),0);
  assert.deepEqual((await graphOrder()).slice(0,4),['leadDistance','acceleration','accelPlan','speed']);
  assert.equal(await page.locator('.graph-up,.graph-down').count(),0);
  assert(await page.locator('.graph-option').first().evaluate(row=>row.querySelector('.graph-handle').getBoundingClientRect().left>=row.querySelector('label').getBoundingClientRect().right),'handle belongs at the right edge');
  const moveBack=await page.locator('[data-graph="speed"] .graph-handle').boundingBox(),beforePedals=await page.locator('[data-graph="accelPlan"].graph-option').boundingBox();
  await page.mouse.move(moveBack.x+moveBack.width/2,moveBack.y+moveBack.height/2);await page.mouse.down();await page.mouse.move(moveBack.x+moveBack.width/2,beforePedals.y+1,{steps:4});await page.mouse.up();
  assert.deepEqual((await graphOrder()).slice(0,4),['leadDistance','acceleration','speed','accelPlan']);
  assert.equal((await graphOrder())[0],'leadDistance');
  const cancelGrab=await page.locator('[data-graph="acceleration"] .graph-handle').boundingBox();
  await page.mouse.move(cancelGrab.x+12,cancelGrab.y+20);await page.mouse.down();await page.mouse.move(cancelGrab.x+12,cancelGrab.y+80);
  await page.keyboard.press('Escape');await page.mouse.up();await page.locator('#graphDialog').waitFor({state:'hidden'});assert.equal(await page.locator('.graph-placeholder').count(),0);assert.equal(await page.locator('.graph-dragging').count(),0);
  await page.locator('#chooseGraphs').click();assert.equal((await graphOrder())[0],'leadDistance');
  await page.locator('#graphOptions input[value="acceleration"]').uncheck();await page.locator('#graphOptions input[value="acceleration"]').check();
  assert.deepEqual(await page.locator('.telemetry-chart').evaluateAll(es=>es.slice(0,2).map(e=>e.dataset.graph)),['leadDistance','acceleration']);
  await page.keyboard.press('Escape');await page.locator('#graphDialog').waitFor({state:'hidden'});assert(await page.evaluate(()=>document.activeElement===document.body),'closing the dialog hands focus to nothing');assert.equal(await page.locator('.telemetry-chart').count(),25);
  await page.evaluate(()=>setTime(.1));
  for(const [id,value] of [['leadDistance','앞차: 12.30'],['leadDistance','TARGET: 12.30'],['leadDistance','목표 차간: 9.50'],['ccncVisible','FF: 표시 중'],['ccncVisible','LF: 표시 안 함'],['ccncDistance','FF: 9.25'],['ccncLateral','LF_LATERAL: 0.70'],['ccncLateral','FF_LATERAL: -0.50'],['ccncLateral','RF_LATERAL: 0.80'],['ccncYRel','FF yRel: -1.87'],['ccncYRel','LF yRel: —'],['ccncYRel','RF yRel: —'],['angle','목표: 3.00'],['autoPedals','가스 출력: 25.00'],['accelPlan','제어 목표: 0.30'],['jerk','요청: 0.40'],['accelRequest','감속 요청: 켜짐'],['longState','속도 제어: 해당'],['longState','비활성: 아님'],['curvature','요청: 0.00123'],['lateralAccel','목표: 1.20'],['rpm','기록값: 1500.00']])assert((await page.locator(`[data-graph="${id}"] .telemetry-legend`).textContent()).includes(value),id+' should show logged data');
  assert((await page.locator('[data-graph="pedals"] .telemetry-source-note').textContent()).includes('기록값이 모두 0'));
  assert((await page.locator('[data-graph="angle"] .telemetry-source-note').textContent()).includes('출력 기록: 이 로그에 유효한 기록 없음'));
  assert(await page.locator('#telemetryGraphs').evaluate(e=>e.scrollHeight>e.clientHeight));
  const videoTop=await page.locator('#video').evaluate(e=>e.getBoundingClientRect().top);
  await page.locator('#telemetryGraphs').evaluate(e=>e.scrollTop=e.scrollHeight);await settle(page);
  assert.equal(await page.locator('#video').evaluate(e=>e.getBoundingClientRect().top),videoTop,'graph scroll must not move the video');
  await page.locator('#telemetryGraphs').evaluate(e=>e.scrollTop=0);
  if(process.env.RV_SCREENSHOTS)await page.screenshot({path:process.env.RV_SCREENSHOTS+'/telemetry-desktop.png'});
  await page.locator('#roadTab').click();await settle(page);assert(await page.locator('#roadView').isVisible());await page.locator('#telemetryTab').click();await settle(page);assert.equal(reads,1,'switching tabs reuses data');
  // The tab choice is remembered.
  await page.locator('#bookmarkTab').click();assert.equal(await page.locator('#bookmarkTab').getAttribute('aria-selected'),'true');assert(await page.locator('#bookmarkView').isVisible());
  assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-analysis-tab')),'bookmarks');
  // Every tab is remembered, 차선·도로 included.
  await page.locator('#laneTab').click();await page.reload();await page.locator('#laneTab[aria-selected=true]').waitFor();assert(await page.locator('#laneView').isVisible());
  await page.locator('#telemetryTab').click();await settle(page);
  await page.reload();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));assert.equal(await page.locator('#telemetryTab').getAttribute('aria-selected'),'true');assert.equal(await page.locator('.telemetry-chart').count(),25);
  assert.equal(await page.locator('.telemetry-chart').first().getAttribute('data-graph'),'leadDistance');
  await page.setViewportSize({width:390,height:844});
  await page.locator('#chooseGraphs').click();await settle(page);const dialog=await page.locator('#graphDialog').boundingBox();assert(dialog.x>=0&&dialog.x+dialog.width<=390&&dialog.y>=0&&dialog.y+dialog.height<=844);
  await page.locator('#graphDialog').evaluate(e=>e.scrollTop=0);
  assert(await page.locator('.graph-option').first().evaluate(row=>row.querySelector('.graph-handle').getBoundingClientRect().left>=row.querySelector('label').getBoundingClientRect().right));
  const touchGrab=await page.locator('[data-graph="acceleration"] .graph-handle').boundingBox(),touchDrop=await page.locator('[data-graph="speed"].graph-option').boundingBox();
  const cdp=await page.context().newCDPSession(page),x=touchGrab.x+touchGrab.width/2,y=touchGrab.y+touchGrab.height/2;
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:touchDrop.y+touchDrop.height/2}]});
  const touchFloating=await page.locator('.graph-dragging .graph-handle').boundingBox();assert(Math.abs(touchFloating.y+touchFloating.height/2-(touchDrop.y+touchDrop.height/2))<2,'touch dragging should track the finger');
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  assert.deepEqual((await graphOrder()).slice(0,3),['leadDistance','speed','acceleration']);await cdp.detach();
  for(const input of await page.locator('#graphOptions input').all())await input.uncheck();
  await page.locator('#graphDialogClose').click();assert((await page.locator('#telemetryGraphs').textContent()).includes('선택된 그래프가 없습니다'));
  await page.reload();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));assert.equal(await page.locator('.telemetry-chart').count(),0);
  await page.locator('#chooseGraphs').click();await page.locator('#graphOptions input[value="speed"]').check();await page.locator('#graphOptions input[value="intervention"]').check();await page.locator('#graphDialogClose').click();
  if(process.env.RV_SCREENSHOTS)await page.screenshot({path:process.env.RV_SCREENSHOTS+'/telemetry-mobile.png',fullPage:true});
  // The graph list (its how-to line at the end) reaches down to 12 px above the floating transport bar, the page scrolled
  // to its end too: on a short phone (Fold cover display) the bar folds into one row there and its room must not stay empty.
  for(const [width,height] of [[390,844],[475,670]]){
   await page.setViewportSize({width,height});await page.evaluate(()=>scrollTo(0,0));await settle(page);
   for(let i=0;i<4;i++){await page.mouse.wheel(0,200);await page.waitForTimeout(60)}await page.evaluate(()=>scrollTo(0,1e6));await settle(page);
   const fit=await page.evaluate(()=>({gap:document.querySelector('.playback').getBoundingClientRect().top-document.getElementById('telemetryGraphs').getBoundingClientRect().bottom,note:document.querySelector('#telemetryGraphs>.telemetry-note:last-child')!==null}));
   assert(fit.gap>=10&&fit.gap<=14,`graphs end 12 px above the bar at ${width}x${height}, got ${fit.gap}`);assert(fit.note,'the how-to line ends the graph list');
  }
  await page.evaluate(()=>scrollTo(0,0));await page.setViewportSize({width:390,height:844});await settle(page);
  // Reset a saved custom order without changing the selected graphs; persist across reloads.
  await page.evaluate(()=>localStorage.setItem('roadviewer-graph-order',JSON.stringify(['intervention','speed'])));
  await page.reload();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));
  assert.equal(await page.locator('.telemetry-chart').first().getAttribute('data-graph'),'intervention');
  await page.locator('#chooseGraphs').click();await page.locator('#graphOrderReset').click();
  assert(await page.locator('#graphDialog').isVisible());assert.deepEqual((await graphOrder()).slice(0,5),['speed','leadDistance','acceleration','accelPlan','jerk']);
  assert.deepEqual(await page.locator('#graphOptions input:checked').evaluateAll(es=>es.map(e=>e.value)),['speed','intervention']);
  assert.deepEqual(await page.locator('.telemetry-chart').evaluateAll(es=>es.map(e=>e.dataset.graph)),['speed','intervention']);
  assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-graph-order')),null);
  const resetBox=await page.locator('#graphOrderReset').boundingBox(),closeBox=await page.locator('#graphDialogClose').boundingBox();assert(Math.abs(resetBox.y-closeBox.y)<2&&resetBox.x+resetBox.width<=closeBox.x&&closeBox.x+closeBox.width<=390);
  await page.locator('#graphDialogClose').click();await page.reload();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));
  assert.deepEqual(await page.locator('.telemetry-chart').evaluateAll(es=>es.map(e=>e.dataset.graph)),['speed','intervention']);
  fail=true;await page.reload();await page.waitForSelector('#retryTelemetry');assert((await page.locator('#telemetryStatus').textContent()).includes('재생성'));fail=false;await page.locator('#retryTelemetry').click();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));
  // A stream starting just after the video clock should have a useful initial readout.
  const original=structuredClone(telemetry.streams.carState);
  async function reloadAtStart(){await page.reload();await page.waitForFunction(()=>document.getElementById('graphTime').textContent.includes('s'));assert.equal(await page.evaluate(()=>t),0)}
  for(const offset of [.04,.1]){
   telemetry.streams.carState={...structuredClone(original),times:original.times.map(t=>t+offset)};
   await reloadAtStart();assert.deepEqual(await page.locator('#telemetrySummary strong').allTextContents(),['72.00 km/h','0.00 m/s²','0.00 °','없음']);
   assert((await page.locator('[data-graph="speed"] .telemetry-legend').textContent()).includes('실제: 72.00'));
   await page.evaluate(()=>setTime(.45));assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—','invalid interior data must remain unavailable');
  }
  telemetry.streams.carState.times=original.times.map(t=>t+.101);
  await reloadAtStart();assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'72.00 km/h');assert((await page.locator('#telemetryStatus').textContent()).includes('미리보기'));
  assert.equal(await page.evaluate(()=>{playing=true;render();const value=document.querySelector('#telemetrySummary strong').textContent;pause();return value}),'—','preview must not fill a real gap during playback');
  telemetry.streams.carState.times=original.times.map(t=>t+.04);
  telemetry.streams.carState.values.speed[0]=null;telemetry.streams.carState.values.steeringPressed[0]=null;
  await reloadAtStart();assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),original.values.speed[1].toFixed(2)+' km/h');assert.equal(await page.locator('#telemetrySummary strong').last().textContent(),'없음','preview should find the first valid sample after invalid leading samples');assert((await page.locator('#telemetryStatus').textContent()).includes('0.050'));
  await page.evaluate(()=>setTime(.04));assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—','invalid data at its actual timestamp must stay invalid');assert.equal(await page.locator('#telemetryStatus').textContent(),'');
  telemetry.streams.carState={...structuredClone(original),times:original.times.map(t=>t-.02)};
  for(const values of Object.values(telemetry.streams.carState.values))for(let i=0;i<6;i++)values[i]=null;
  await reloadAtStart();assert.notEqual(await page.locator('#telemetrySummary strong').first().textContent(),'—','invalid samples straddling zero should still preview the first valid sample');assert((await page.locator('#telemetryStatus').textContent()).includes('0.040'));
  telemetry.streams.carState={...structuredClone(original),times:original.times.map(t=>t+.3)};
  await reloadAtStart();assert.deepEqual(await page.locator('#telemetrySummary strong').allTextContents(),['—','—','—','확인 불가'],'a genuinely late stream must remain unavailable');
  telemetry.streams.carState={times:[-.02,0,.02],values:{speed:[72,null,73]}};
  await reloadAtStart();assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—','an interior invalid sample must not borrow future data');
  const tailValues=Object.fromEntries(Object.entries(original.values).map(([key,values])=>[key,values.slice(0,19)]));
  telemetry.streams.carState={times:Array.from({length:19},(_,i)=>i/10),values:structuredClone(tailValues)};
  await reloadAtStart();await page.evaluate(()=>setTime(2));assert.notEqual(await page.locator('#telemetrySummary strong').first().textContent(),'—','short continuous telemetry tail should hold like model/video');assert.equal(await page.locator('#telemetrySummary strong').last().textContent(),'없음');
  telemetry.streams.carState.values.speed[18]=null;telemetry.streams.carState.values.steeringPressed[18]=null;
  await reloadAtStart();await page.evaluate(()=>setTime(2));assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—');assert.equal(await page.locator('#telemetrySummary strong').last().textContent(),'확인 불가','invalid final values must not be held');
  telemetry.streams.carState={times:Array.from({length:19},(_,i)=>i/10-.1),values:structuredClone(tailValues)};
  await reloadAtStart();await page.evaluate(()=>setTime(2));assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—','real short telemetry stays unavailable');
  telemetry.streams.carState={times:[...Array.from({length:16},(_,i)=>i/10),1.8],values:Object.fromEntries(Object.entries(tailValues).map(([key,values])=>[key,values.slice(0,17)]))};
  await reloadAtStart();await page.evaluate(()=>setTime(2));assert.equal(await page.locator('#telemetrySummary strong').first().textContent(),'—','missing tail samples must not be held');
  telemetry.streams.carState={times:[],values:{}};
  await reloadAtStart();assert.deepEqual(await page.locator('#telemetrySummary strong').allTextContents(),['—','—','—','확인 불가'],'missing streams stay unavailable');
  // The live panel shares the telemetry request, but never the previous segment's series.
  telemetry.streams.carState=structuredClone(original);
  const car=telemetry.streams.carState.values,control=telemetry.streams.carControl.values;
  car.steeringAngle[11]=32.5;car.brakePressed[11]=true;car.gasPressed[11]=false;
  control.commandTorque[11]=-.001;control.latActive[12]=false;control.latActive[13]=null;
  telemetry.streams.controlsState.values.actualLateralAccel[11]=null;
  car.speed[11]=72;
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>localStorage.setItem('roadviewer-analysis-tab','live'));
  const before=reads;
  await page.reload();await page.waitForSelector('#liveTab[aria-selected=true]');
  const liveText=key=>page.locator('[data-live="'+key+'"]').textContent();
  await page.waitForFunction(()=>document.querySelector('[data-live="angle"]').textContent==='0.0°');
  await page.evaluate(()=>{document.getElementById('mapTab').hidden=false;document.getElementById('bookmarkCount').textContent='12'});
  // Signed gauge geometry relative to its centre: positive is right. A tick that is not shown is null.
  const gauges=()=>page.evaluate(()=>Object.fromEntries([['angle','targetAngle'],['lateral','targetLateral'],['torque','targetTorque'],['actual','command']].map(([actual,target])=>{
   const el=key=>document.querySelector('[data-live="'+key+'"]'),bar=el(actual+'Bar').getBoundingClientRect(),tick=el(target+'Tick');
   const axis=tick.parentElement.getBoundingClientRect(),centre=axis.left+axis.width/2,half=axis.width/2,box=tick.getBoundingClientRect();
   const round=n=>Math.round(n*100)/100;
   const left=round((bar.left-centre)/half),right=round((bar.right-centre)/half);
   return [actual,{fill:Math.abs(left)>Math.abs(right)?left:right,oneSided:Math.min(Math.abs(left),Math.abs(right))<=.01,
    tick:getComputedStyle(tick).visibility==='visible'?round((box.left+box.width/2-centre)/half):null}];
  })));
  // The acceleration gauge beside the wheel: positive is up.
  const accelGauge=()=>page.evaluate(()=>{
   const el=key=>document.querySelector('[data-live="'+key+'"]'),bar=el('actualSlider').getBoundingClientRect(),tick=el('commandSlider'),box=tick.getBoundingClientRect();
   const axis=tick.parentElement.getBoundingClientRect(),centre=axis.top+axis.height/2,half=axis.height/2;
   return {height:axis.height,fill:(centre-bar.top-bar.height/2)/half,tick:getComputedStyle(tick).visibility==='visible'?(centre-box.top-box.height/2)/half:null};
  });
  const near=(actual,expected,label)=>assert(actual!==null&&Math.abs(actual-expected)<=.02,label+': '+actual+' vs '+expected);
  for(const width of [320,344,360,412,390]){
   await page.setViewportSize({width,height:844});await settle(page);
   const fit=await page.evaluate(async()=>{
    await document.fonts.ready;
    const tabs=[...document.querySelectorAll('.vehicle-tabs button')];
    return matchMedia('(pointer:coarse)').matches&&document.fonts.check('14px "Pretendard Variable"')&&
     document.documentElement.scrollWidth<=innerWidth&&tabs.length===6&&tabs.every(button=>{
      const range=document.createRange();range.selectNodeContents(button.firstChild);
      return range.getClientRects().length===1&&button.scrollWidth<=button.clientWidth&&button.clientWidth>=44&&button.clientHeight>=44;
     });
   });
   assert(fit,'single-line touch tabs at '+width);
  }
  for(const width of [320,344,390,820,1440]){
   await page.setViewportSize({width,height:844});await settle(page);
   assert(await page.evaluate(()=>{
    // The longest readouts these fields can show, so a big turn cannot clip or collide.
    const long={angle:'좌 456.7°',targetAngle:'좌 456.7°',lateral:'우 10.48 m/s²',targetLateral:'우 10.52',torque:'좌 100%',targetTorque:'좌 100%',
     plan:'-10.00',command:'-10.00',output:'-10.00',leadDistance:'앞차 없음',leadAccel:'-10.0 m/s²',leadSpeed:'188.8 km/h',egoSpeed:'188.8 km/h',actual:'-10.00 m/s²'},old={};
    for(const key in long){const el=document.querySelector('[data-live="'+key+'"]');old[key]=el.textContent;el.textContent=long[key]}
    const view=document.getElementById('liveView');
    const stack=view.querySelector('.live-long .live-gauges'),axes=[...stack.querySelectorAll('.live-axis')].map(el=>el.getBoundingClientRect());
    const fullRows=axes.length===5&&axes.every((axis,i)=>Math.abs(axis.width-stack.getBoundingClientRect().width)<1&&
     axis.height===axes[0].height&&(!i||axis.top>axes[i-1].bottom+20));
    const fits=fullRows&&view.scrollWidth<=view.clientWidth&&[...view.querySelectorAll('.live-gauge,.live-pedals>div,.live-long dl')].every(row=>{
     const boxes=[...row.children].filter(el=>!el.matches('.live-axis')).map(el=>{const range=document.createRange();range.selectNodeContents(el);return range.getBoundingClientRect()});
     return boxes.every((box,i)=>box.height<=(row.matches('dl')?48:24)&&(i?boxes[i-1].right<box.left:true)&&box.right<=row.getBoundingClientRect().right+.5);
    });
    for(const key in old)document.querySelector('[data-live="'+key+'"]').textContent=old[key];
    return fits;
   }),'live gauges fit at '+width);
  }
  await page.setViewportSize({width:390,height:844});await settle(page);
  await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));await settle(page);
  assert(await page.evaluate(()=>document.querySelector('.live-long').getBoundingClientRect().bottom<=document.querySelector('.playback').getBoundingClientRect().top),'transport clears the live panel');
  await page.evaluate(()=>window.scrollTo(0,0));await settle(page);
  const videoRect=await page.locator('#video').boundingBox();
  const paused=await page.evaluate(()=>{
   setTime(.1);playing=true;setTime(.11,false,true);
   const at=performance.now();pause();
   return [document.querySelector('[data-live="angle"]').textContent,performance.now()-at];
  });
  assert.equal(paused[0],'좌 32.5°');assert(paused[1]<=200,'final readout within 200ms');
  assert.equal(await liveText('targetTorque'),'0%');assert.equal(await liveText('torque'),'좌 10%');
  assert.equal(await liveText('lateral'),'우 0.48 m/s²');
  // The same pause leaves every gauge at the final sample: left turn, right lateral acceleration, left torque.
  const held=await gauges();
  assert(Object.values(held).every(axis=>axis.oneSided),'bars grow from the centre');
  near(held.angle.fill,-((32.5/90)**.6),'left angle fills left');near(held.angle.tick,-((3/90)**.6),'target angle tick');
  near(held.lateral.fill,.16,'right lateral fills right');near(held.lateral.tick,.4,'target lateral tick');
  const accel=await accelGauge();assert(accel.height>=50,'the vertical gauge has room to read');
  near(accel.fill,(Math.sin(.66)/4)**.7,'acceleration fills up');near(accel.tick,.05**.7,'commanded acceleration tick');
  near(held.actual.fill,accel.fill,'same horizontal and vertical acceleration');near(held.actual.tick,accel.tick,'same command');
  const arc=key=>page.locator('[data-live="'+key+'"]').evaluate(el=>getComputedStyle(el).visibility==='visible'?parseFloat(el.style.transform.slice(7))/90:null);
  near(await arc('arc'),held.angle.fill,'wheel dot tracks angle');near(await arc('aimArc'),held.angle.tick,'wheel ring tracks target');
  near(held.torque.fill,-.1,'left torque fills left');near(held.torque.tick,0,'target torque tick');
  assert.equal(await liveText('brake'),'밟음');assert.equal(await liveText('gas'),'뗌');
  assert.equal(await liveText('accel'),'0.00');assert.equal(await liveText('decel'),'0.20');
  await page.evaluate(()=>setTime(.12));assert.equal(await liveText('targetAngle'),'꺼짐');
  const off=await gauges();
  assert.deepEqual([off.angle.tick,off.lateral.tick,off.torque.tick],[null,null,null],'no target ticks while steering control is off');
  assert.equal(await arc('aimArc'),null);
  assert(off.angle.fill<0&&off.torque.fill===0,'the measured angle stays, applied torque empties');
  await page.evaluate(()=>setTime(.13));assert.equal(await liveText('targetAngle'),'—');
  assert.equal((await gauges()).angle.tick,null,'no target tick for an unknown state');
  await page.evaluate(()=>setTime(1));near((await accelGauge()).fill,-((-Math.sin(6)/4)**.7),'braking fills down');
  await page.evaluate(()=>setTime(1.3));assert.equal(await liveText('command'),'꺼짐');
  assert.equal((await gauges()).actual.tick,null);
  assert.equal((await accelGauge()).tick,null,'no command tick while longitudinal control is off');
  assert.equal(await page.evaluate(()=>{
   let reads=0;
   const nodes=document.querySelectorAll('#liveView,#liveView *');
   const fields=['offsetWidth','offsetHeight','offsetTop','offsetLeft','clientWidth','clientHeight','scrollWidth','scrollHeight'];
   for(const node of nodes){
    node.getBoundingClientRect=()=>{reads++;return {}};
    for(const key of fields)Object.defineProperty(node,key,{configurable:true,get(){reads++;return 0}});
   }
   try{playing=true;for(let i=0;i<20;i++)setTime(i/100,false,true)}
   finally{playing=false;for(const node of nodes){delete node.getBoundingClientRect;for(const key of fields)delete node[key]}}
   return reads;
  }),0,'no live layout reads during playback');
  // The car ahead: distance, and its acceleration from one uninterrupted track only.
  const lead=async at=>{
   await page.evaluate(at=>setTime(at),at);
   return page.evaluate(()=>{
    const el=key=>document.querySelector('[data-live="'+key+'"]'),box=key=>el(key).getBoundingClientRect();
    const track=key=>el(key).closest('.live-axis').getBoundingClientRect(),d=track('leadDistanceBar'),a=track('leadAccelBar'),centre=a.left+a.width/2,bar=box('leadAccelBar');
    const speedFill=key=>box(key+'Bar').width/track(key+'Bar').width;
    return {speed:el('leadSpeed').textContent,leadFill:speedFill('leadSpeed'),egoFill:speedFill('egoSpeed'),distance:el('leadDistance').textContent,accel:el('leadAccel').textContent,fill:box('leadDistanceBar').width/d.width,
     strength:Number(el('leadDistanceBar').style.opacity),signed:bar.width<.5?0:(bar.left+bar.width/2-centre>0?1:-1)*bar.width/(a.width/2)};
   });
  };
  const setLead=(key,frames)=>page.evaluate(({key,frames})=>{
   data.key=key;frames.forEach((frame,i)=>Object.assign(data.frames[i],{egoSpeedKph:72,selected:null,leads:[]},frame));selectAnalysisTab('live');
  },{key,frames});
  const ids=Array.from({length:41},(_,i)=>i);
  // Track 7 brakes at 2 m/s² until 1 s, then track 8, 30 m further away, speeds up at 1 m/s².
  await setLead('lead-tracks',ids.map(i=>({selected:i<20?{x:25,y:0,radar:true,trackId:7,vRel:-2*i/20}:{x:55,y:0,radar:true,trackId:8,vRel:5+(i-20)/20}})));
  await page.waitForFunction(()=>{setTime(.5);return document.querySelector('[data-live="leadAccel"]').textContent==='-2.0 m/s²'});
  const braking=await lead(.5);
  assert.equal(braking.speed,'68.4 km/h');near(braking.leadFill,68.4/140,'radar speed');
  const moving=await lead(.8);
  near(moving.leadFill,(72-1.6*3.6)/140,'lead scale');near(moving.egoFill,(72+Math.sin(6.4))/140,'ego scale');
  assert.equal(braking.distance,'25.0 m');near(braking.fill,.25**.6,'distance fill');near(braking.signed,-(.5**.7),'a braking lead fills left');
  assert.equal((await lead(.1)).accel,'—','no slope from too little history');
  assert.equal((await lead(.95)).accel,'-2.0 m/s²','the slope before a switch ignores the next car');
  for(const at of [1,1.1,1.2]){const v=await lead(at);assert.equal(v.accel,'—','no spike after a track switch at '+at);assert.equal(v.signed,0);assert.equal(v.distance,'55.0 m')}
  const away=await lead(1.5);assert.equal(away.accel,'+1.0 m/s²');near(away.signed,.25**.7,'an accelerating lead fills right');
  assert(away.strength<braking.strength,'a closer lead is drawn stronger');
  assert.equal(await liveText('egoSpeed'),await page.evaluate(()=>(72+Math.sin(1.5*8)).toFixed(1)+' km/h'));
  // Model leads stand in for a missing radarState lead only when likely; an unlikely one is no lead at all.
  await setLead('lead-model',ids.map(i=>({leads:[{x:40,y:0,p:i<20?.9:.1,speedKph:72+3.6*i/20}]})));
  await page.waitForFunction(()=>{setTime(.5);return document.querySelector('[data-live="leadAccel"]').textContent==='+1.0 m/s²'});
  const model=await lead(.5);assert.equal(model.distance,'40.0 m');assert.equal(model.speed,'73.8 km/h');near(model.leadFill,73.8/140,'model speed');
  const none=await lead(1.5);assert.deepEqual([none.distance,none.speed,none.accel,none.fill,none.leadFill,none.signed],['앞차 없음','—','—',0,0,0]);
  await page.locator('#roadTab').click();await settle(page);
  assert.deepEqual(await page.locator('#video').boundingBox(),videoRect);
  assert.equal(await page.evaluate(()=>{
   const observer=new MutationObserver(()=>{});
   observer.observe(document.getElementById('liveView'),{attributes:true,childList:true,characterData:true,subtree:true});
   setTime(.11);setTime(.8,false,true);pause();
   const changes=observer.takeRecords().length;observer.disconnect();return changes;
  }),0,'inactive panel untouched');
  assert.equal(reads,before+3,'one read per loaded segment');
  car.steeringAngle[11]=-23;
  await page.evaluate(()=>{data.key='next-segment';selectAnalysisTab('live');setTime(.11)});
  await page.waitForFunction(()=>document.querySelector('[data-live="angle"]').textContent==='우 23.0°');
  near((await gauges()).angle.fill,(23/90)**.6,'right angle fills right');
  assert.equal(reads,before+4);
  fail=true;await page.reload();await page.waitForSelector('#retryLive');
  assert.match(await page.locator('#liveStatus').textContent(),/재생성/);
  fail=false;await page.locator('#retryLive').click();
  await page.waitForFunction(()=>document.querySelector('[data-live="angle"]').textContent==='0.0°');
  const streams=telemetry.streams;telemetry.streams={};
  await page.reload();await page.waitForSelector('#retryLive');
  assert.match(await page.locator('#liveStatus').textContent(),/기록된 차량 정보/);
  telemetry.streams=streams;await page.locator('#retryLive').click();
  await page.waitForFunction(()=>document.querySelector('[data-live="gas"]').textContent==='밟음 10%');
  assert.deepEqual(errors,[]);console.log('PASS: telemetry and live tabs, background loading for the event track, raw timing, gaps, synchronized seeking/playback, popup choices, persistence, scrolling, mouse/touch reordering, saved order, start-boundary readouts, centered zoom playback/drag and retry');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
