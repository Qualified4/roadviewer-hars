const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
(async()=>{
 const browser=require('./browser-helpers.cjs').keepControls(await chromium.launch({headless:true}));
 try{
  const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  const videos={front:{start:0,duration:2,frames:20},qcamera:{start:.1,duration:2,frames:20},wide:{start:.2,duration:2,frames:20}};
  const data={route:'three cameras',key:'cameras',duration:2.2,warnings:[],video:videos.front,videos,defaultVideo:'front',frames:Array.from({length:45},(_,i)=>({t:i/20,id:i,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[],cameraInfo:{device:'mici',sensor:'os04c10',wideSensor:'os04c10',calibrationStatus:'calibrated',rpy:[.02,.01,-.03],wideRpy:[.01,-.02,.04]},overlay:{geometry:{basis:[[.5,.5,1],[.85,0,0],[0,1.5,0]],height:1.22,lanes:[],edges:[],position:[[5,0,0],[20,1,0],[50,3,0]]}}}))};
  let failFront=false,legacy=false,checking=0,driveDown=false,noWide=false;const requested=[];
  let release,hold=new Promise(resolve=>{release=resolve});
  let releaseCopy;const copyHold=new Promise(resolve=>{releaseCopy=resolve});
  const serve=async route=>{
   const url=new URL(route.request().url()),p=url.pathname;
   if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
   if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
   // The replay loads vehicle data in the background for the event track; none here.
   if(p.endsWith('/telemetry'))return route.fulfill({status:404,json:{error:'차량 정보 없음'}});
   if(p.endsWith('/data'))return route.fulfill({json:legacy?{...data,videos:undefined,video:videos.qcamera,defaultVideo:undefined}:noWide?{...data,videos:{front:videos.front,qcamera:videos.qcamera}}:data});
   if(p.endsWith('/video')){
    if(hold)await hold;
    if(route.request().headers()['x-roadviewer-whole-video']==='1')await copyHold;
    // The page's background copy of the whole video (app.js) is not a choice of source.
    if(route.request().headers()['x-roadviewer-whole-video']!=='1')requested.push(url.searchParams.get('source'));
    if(failFront&&url.searchParams.get('source')==='front')return route.fulfill({status:404,body:'missing'});
    // The server's answers while Google Drive is being checked (first visit) or unreachable.
    if(checking>0){checking--;return route.fulfill({status:503,json:{error:'storage_checking',message:'영상 저장소 연결을 확인하는 중입니다. 잠시 후 다시 시도하세요.'},headers:{'Retry-After':'1'}})}
    if(driveDown)return route.fulfill({status:503,json:{error:'storage_unavailable',message:'영상 저장소(Google Drive)에 연결할 수 없습니다. 인터넷과 Google Drive 연결을 확인하세요.'}});
    const body=fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
    if(range){const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),body.length-1):body.length-1;return route.fulfill({status:206,body:body.subarray(start,end+1),contentType:'video/mp4',headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${body.length}`}})}
    return route.fulfill({body,contentType:'video/mp4',headers:{'Accept-Ranges':'bytes'}});
   }
   const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
   return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.woff2')?'font/woff2':name.endsWith('.png')?'image/png':'image/svg+xml'});
  };
  await page.route('https://rv.test/**',serve);
  await page.goto('https://rv.test/view/test/',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>videoReadyPending);
  await page.waitForTimeout(16000);
  const notice=await page.locator('#videoNotice').isVisible();
  assert(notice,'no preparation notice after 16s');
  assert(await page.evaluate(()=>videoSource==='front'&&videoReadyPending&&!$('videoDiagnosis').open));
  await page.locator('#videoNotice').click();
  assert.match(await page.locator('#diagnosisSummary').textContent(),/최근 안내 당시.*영상 준비가 길어지고 있습니다/s);
  const recorded=(await page.locator('#diagnosisSummary').textContent()).split('\n\n')[0];
  await page.locator('#diagnosisClose').click();
  release();hold=null;await page.waitForFunction(()=>!loading);
  assert(await page.locator('#videoNotice').isHidden());
  await page.evaluate(()=>{v.playbackRate=.25;toggle()});
  await page.waitForFunction(()=>playing&&!v.paused&&v.currentTime>0);
  releaseCopy();
  await page.waitForFunction(()=>wholeVideo?.url&&playing&&!v.paused&&!v.src.startsWith('blob:'));
  await page.evaluate(()=>pause());
  await page.waitForFunction(()=>v.src.startsWith('blob:')&&v.readyState>=3&&!v.seeking);
  const readDiagnosis=async()=>{
   await page.locator('#replayDownload>summary').click();
   await page.locator('#videoDiagnosisButton').click();
   const text=await page.locator('#diagnosisSummary').textContent();
   await page.locator('#diagnosisClose').click();return text;
  };
  const paused=await readDiagnosis();
  assert.match(paused,/현재\n일시정지 · front · blob/);
  assert.equal(paused.split('\n\n')[0],recorded,'D-2 pause to Blob');
  assert.doesNotMatch(paused,/미측정(?:초|회|ms|배속)/,'D-3 missing units');
  assert.match(paused,/겹쳐보기 · 기존 방식[\s\S]*화면 \d+×\d+ CSS px · DPR [\d.]+/);
  const measures=await page.evaluate(()=>{
   const stats=createOverlayStats(),mark=(now,callbacks,total,dropped)=>stats.sample({now,callbacks,total,dropped,rate:1},'기존 방식');
   const initial=[pictureTick,t];
   mark(0,10,20,1);stats.frame(20);stats.frame(80);
   stats.request(3);stats.complete(2);stats.present(10,20);stats.request(5);stats.complete(6);stats.present(70,80);
   mark(550,17,29,3);stats.complete(3);stats.present(548,552);
   const one=stats.snapshot();mark(1100,18,30,3);const two=stats.snapshot();
   stats.end('일시정지');const saved=stats.summary();
   stats.sample({now:1200,rate:1,total:30},'별도 스레드');
   stats.sample({now:1800,rate:1,total:1},'별도 스레드');
   const zero=stats.snapshot(),both=stats.summary();
   return {initial,after:[pictureTick,t],one,two,saved,zero,both,screen:overlayPlayback.summary(),size:[$('videoOverlay').width,$('videoOverlay').height]};
  });
  assert.deepEqual(measures.initial,measures.after);
  const {one,two,zero}=measures;
  assert.deepEqual([one.seconds,one.frames,one.long,one.requests,one.shown,one.prep,one.draw,one.maxDraw,one.p95,one.over,one.callbacks,one.total,one.dropped],[.55,2,1,2,2,8,8,6,60,1,7,9,2]);
  assert.equal(two.shown,3);assert.equal(two.maxGap,472);
  assert.equal(zero.shown,0);assert.equal(zero.total,null);assert.equal(zero.callbacks,null);
  assert.match(measures.saved,/단기 표본[\s\S]*그리기 평균 3.7ms/);
  assert.match(measures.both,/기존 방식[\s\S]*별도 스레드[\s\S]*전달 0.0회[\s\S]*미지원 또는 역행/);
  assert(measures.screen.includes('캔버스 '+measures.size.join('×')+' px'));
  await page.evaluate(()=>{v.playbackRate=1;setTime(0)});
  await page.waitForFunction(()=>!v.seeking);
  const position=await page.evaluate(()=>{
   showError('검사');const m=document.querySelector('.video-messages'),style=getComputedStyle(m);
   const result={hud:style.getPropertyValue('--hud-h'),bottom:style.bottom,errorTop:$('error').getBoundingClientRect().top,errorBottom:$('error').getBoundingClientRect().bottom,tools:document.querySelector('.video-tools').getBoundingClientRect().top,stage:$('videoStage').getBoundingClientRect().top};
   showError('');$('warnings').hidden=false;$('warnings').textContent='검사';
   result.warningBottom=$('warnings').getBoundingClientRect().bottom;$('warnings').hidden=true;return result;
  });
  console.log('message position',position);
  assert(position.errorBottom<position.tools&&position.errorTop>position.stage&&position.warningBottom<position.tools&&position.tools-position.errorBottom<=10);
  assert(await page.locator('#videoNotice').isHidden());
  assert.equal(await page.evaluate(()=>videoSource),'front');assert(requested.includes('front'));
  // Each camera uses its own start offset: preview small offsets, preserve real missing intervals.
  for(const [source,visible] of [['qcamera',true],['wide',false],['front',true]]){
   await page.evaluate(source=>selectVideo(source),source);await page.waitForFunction(()=>!loading&&!v.seeking);
   if(source==='qcamera')assert.doesNotMatch(await readDiagnosis(),/최근 안내 당시/);
   assert.equal(await page.locator('#video').isVisible(),visible,source+' initial visibility');
   assert.equal(await page.locator('#noVideo').isVisible(),!visible);
   assert.deepEqual(await page.evaluate(()=>({t,playing,time:v.currentTime,paused:v.paused})),{t:0,playing:false,time:0,paused:true});
  }
  for(const width of [320,768,1280]){
   await page.setViewportSize({width,height:900});
   const box=await page.locator('#videoSourceChoice').boundingBox();assert(box.x>=0&&box.x+box.width<=width);
  }
  // A queued animation frame can predate performance.now() recorded when playback resumes.
  await page.evaluate(()=>{pause();setTime(.75)});
  await page.waitForFunction(()=>!v.seeking&&v.readyState>=3);
  const clockSteps=await page.evaluate(()=>{
   const schedule=window.requestAnimationFrame;window.requestAnimationFrame=()=>0;
   try{toggle();const start=last;tick(start-16);const first=t;tick(start+20);return [first,t]}
   finally{pause();window.requestAnimationFrame=schedule}
  });
  assert.equal(clockSteps[0],.75,'a stale animation frame must not rewind playback');
  assert(Math.abs(clockSteps[1]-.77)<1e-9,'the next frame must count only time since resume');
  // Which source the app's loadedmetadata handler (it seeks to the replay time) has run for: this listener comes after it.
  await page.evaluate(()=>{v.addEventListener('loadedmetadata',()=>{window.metadataSrc=v.src})});
  await page.evaluate(()=>{pause();setTime(.75)});
  await page.locator('#videoSourceChoice').click();await page.getByRole('option',{name:'와이드',exact:true}).click();
  // A paused source reloads from its background whole-video copy (a blob: URL) as soon as that has been read. The app's
  // loading flag alone does not mean the media element has finished that reload and its pending seek; nor do
  // readyState and seeking: the swap can land after a wait on those (CI read time 0), and the local copy can read as
  // ready at time 0 before loadedmetadata is handled and the seek starts. So the swap is waited for, then its seek.
  await page.waitForFunction(()=>!loading&&videoSource==='wide'&&v.src.startsWith('blob:')&&window.metadataSrc===v.src&&!v.seeking&&v.readyState>=3);
  let state=await page.evaluate(()=>({t,playing,time:v.currentTime,overlay:$('videoOverlay').hidden}));
  assert.equal(state.t,.75);assert.equal(state.playing,false);assert(Math.abs(state.time-.55)<.02,JSON.stringify(state));
  assert.equal(await page.locator('#videoOverlayToggle').getAttribute('aria-pressed'),'true');assert.doesNotMatch(await page.locator('#overlayStatus').textContent(),/없습니다|표시할 수 없습니다|재분석/);
  assert(await page.locator('#videoOverlay').isVisible());
  const wide=await page.evaluate(()=>{const c=$('videoOverlay');return {path:data.frames[idx].overlay.path,pixels:c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v>0)}});assert(wide.pixels,'wide overlay actually draws');
  await page.evaluate(()=>{window.savedWideInfo=data.frames[idx].cameraInfo;data.frames[idx].cameraInfo={...savedWideInfo,wideRpy:null};overlayGeometryCache.clear();render()});
  assert(await page.locator('#videoOverlay').isHidden());assert.match(await page.locator('#overlayStatus').textContent(),/재분석/);
  await page.evaluate(()=>{data.frames[idx].cameraInfo=savedWideInfo;overlayGeometryCache.clear();render()});
  await page.evaluate(()=>selectVideo('front'));await page.waitForFunction(()=>!loading);
  assert.notDeepEqual(await page.evaluate(()=>data.frames[idx].overlay.path),wide.path,'front switch must not reuse wide projection');
  await page.evaluate(()=>selectVideo('wide'));await page.waitForFunction(()=>!loading);
  assert.deepEqual(await page.evaluate(()=>data.frames[idx].overlay.path),wide.path,'switching back recovers the same projection');
  state=await page.evaluate(()=>new Promise(resolve=>{
   const ready=()=>{if(loading||!playing||videoSource!=='front')return;v.removeEventListener('canplay',ready);const state={t,playing,time:v.currentTime};pause();resolve(state)};
   v.addEventListener('canplay',ready);toggle();selectVideo('front');
  }));
  assert.equal(state.t,.75,JSON.stringify(state));assert.equal(state.playing,true);assert(Math.abs(state.time-state.t)<.02,JSON.stringify(state));
  await page.evaluate(()=>{pause();setTime(.9);videoFailure('test error')});
  await page.waitForFunction(()=>!loading&&videoSource==='qcamera');
  assert.equal(await page.evaluate(()=>t),.9);assert.equal(await page.evaluate(()=>playing),false);
  assert.equal(await page.locator('#videoSourceChoice').textContent(),'전방 · 저용량');
  failFront=true;await page.reload();await page.waitForFunction(()=>!loading&&videoSource==='qcamera');
  assert.match(await page.locator('#errorText').textContent(),/전방 · 저용량/);
  legacy=true;await page.reload();await page.waitForFunction(()=>!loading);
  assert(await page.locator('#videoSourceControl').isHidden());assert.equal(await page.evaluate(()=>videoSource),'qcamera');
  assert.equal(requested.at(-1),null);
  await page.locator('#replayDownload>summary').click();await page.locator('#videoDiagnosisButton').click();
  assert.deepEqual(await page.locator('#diagnosisActions button').allTextContents(),['같은 화질 다시 시도']);
  await page.locator('#diagnosisActions button').click();await page.waitForFunction(()=>!loading&&videoSource==='qcamera');
  // First visit while the store is still being checked: the same camera loads again by itself and plays, no error.
  legacy=false;failFront=false;checking=2;await page.reload();
  await page.waitForFunction(()=>!loading&&videoSource==='front'&&v.readyState>=2,null,{timeout:15000});
  assert.equal(checking,0);assert(await page.locator('#error').isHidden());assert(await page.locator('#video').isVisible());
  // Unreachable Drive: the server's message (naming Google Drive) is shown, not a NAS one, and the log still replays.
  driveDown=true;await page.reload();
  await page.waitForFunction(()=>document.getElementById('errorText')?.textContent==='영상 저장소(Google Drive)에 연결할 수 없습니다. 인터넷과 Google Drive 연결을 확인하세요.'&&!document.getElementById('error').hidden,null,{timeout:15000});
  assert(!(await page.locator('#errorText').textContent()).includes('NAS'));
  await page.waitForFunction(()=>!document.getElementById('play').disabled);
  // Default quality per connection: phones and tablets whose browser does not report it count as mobile data (qcamera),
  // Android's Wi-Fi uses the Wi-Fi choice (front); both are chosen in the 재생 화질 dialog and kept in this browser.
  driveDown=false;
  const open=async(context,expected,label)=>{
   const p=await context.newPage();p.on('pageerror',e=>errors.push(e.message));await p.route('https://rv.test/**',serve);
   requested.length=0;await p.goto('https://rv.test/view/test/');await p.waitForFunction(()=>!loading&&videoSource);
   assert.equal(await p.evaluate(()=>videoSource),expected,label);assert.deepEqual(requested.filter(Boolean),[expected],label);
   return p;
  };
  const choose=async(p,group,value,note)=>{
   await p.locator('#videoSourceChoice').click();await p.locator('.rv-choice-action').click();
   assert(await p.locator('#videoQualityDialog').evaluate(d=>d.open));assert(!(await p.locator('.rv-choice-dialog').evaluate(d=>d.open)));
   assert.equal(await p.locator('#videoQualityNetwork').textContent(),note);
   await p.locator(`input[name="${group}"][value="${value}"]`).check();await p.locator('#videoQualityClose').click();
   assert(await p.evaluate(()=>document.activeElement===document.body),'closing hands focus to nothing');
  };
  for(const viewport of [{width:390,height:844},{width:1024,height:1366}]){
   const context=await browser.newContext({hasTouch:true,isMobile:true,viewport});
   let p=await open(context,'qcamera',JSON.stringify(viewport));
   await p.evaluate(()=>videoFailure('test error'));await p.waitForFunction(()=>!loading&&videoSource==='front');
   await context.close();
  }
  const phone=await browser.newContext({hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
  let p=await open(phone,'qcamera','unknown network on a phone');
  await choose(p,'qualityCellular','front','현재 연결을 확인할 수 없어 모바일 데이터 설정을 따릅니다.');await p.close();
  p=await open(phone,'front','mobile data set to high quality');await p.close();
  await phone.addInitScript(()=>Object.defineProperty(navigator,'connection',{configurable:true,value:{type:'wifi',addEventListener(){}}}));
  p=await open(phone,'front','Wi-Fi on Android');
  await choose(p,'qualityWifi','qcamera','현재 연결: 와이파이 · 유선');await p.close();
  p=await open(phone,'qcamera','Wi-Fi set to low quality');await phone.close();
  const desktop=await browser.newContext();
  p=await open(desktop,'front','desktop');await choose(p,'qualityWifi','qcamera','현재 연결을 확인할 수 없어 와이파이 · 유선 설정을 따릅니다.');await p.close();
  p=await open(desktop,'qcamera','desktop set to low quality');
  await p.locator('#speedChoice').click();assert(await p.locator('.rv-choice-action').isHidden(),'only the camera list has 기본 화질');
  await p.keyboard.press('Escape');await desktop.close();
  // 마지막으로 고른 화질 유지 (off by default): off, a camera picked on one log does not carry to the next. Turned on, it
  // keeps the camera shown then, and afterwards the last one picked from the list (wide too), ahead of the default quality;
  // a camera the page fell back to after a failure is not a pick, a log without the kept camera opens on the default,
  // and turned off again the default quality applies.
  const pick=async(p,name,source)=>{
   await p.locator('#videoSourceChoice').click();await p.getByRole('option',{name,exact:true}).click();
   await p.waitForFunction(source=>!loading&&videoSource===source,source);
  };
  const keep=async(p,on)=>{
   await p.locator('#videoSourceChoice').click();await p.locator('.rv-choice-action').click();
   assert.equal(await p.locator('#keepVideoSource').isChecked(),!on,'the switch shows the kept setting');
   await p.locator('#keepVideoSource').setChecked(on);await p.locator('#videoQualityClose').click();
  };
  const kept=await browser.newContext();
  p=await open(kept,'front','keep: default');await pick(p,'전방 · 저용량','qcamera');await p.close();
  p=await open(kept,'front','keep off: a pick is not carried');await pick(p,'전방 · 저용량','qcamera');await keep(p,true);await p.close();
  p=await open(kept,'qcamera','keep on: the camera shown when turned on');await pick(p,'와이드','wide');await p.close();
  p=await open(kept,'wide','keep on: the last camera picked');
  await p.evaluate(()=>videoFailure('test error'));await p.waitForFunction(()=>!loading&&videoSource!=='wide');await p.close();
  p=await open(kept,'wide','keep on: a failure fallback is not a pick');await p.close();
  noWide=true;p=await open(kept,'front','keep on: a log without the kept camera');noWide=false;
  await keep(p,false);await p.close();
  p=await open(kept,'front','keep off again: the default quality');await kept.close();
  // Synthetic samples exercise the decision alone. The browser media, visibility and clock remain native.
  await page.evaluate(()=>{
   const base={visible:true,following:true,playing:true,ready:3,rate:1,callbacks:0,media:null,total:20,dropped:20,time:0};
   let state,now;
   const step=(change={},ms=500)=>{
    now+=ms;state=stepPlaybackWatch(state,{...base,...change,now});return state;
   };
   const start=(sample={})=>{state=null;now=0;step(sample,0)};
   const run=(n,change)=>{for(let i=0;i<n;i++)step(change)};
   const check=(ok,why)=>{if(!ok)throw Error(why+' '+JSON.stringify(state))};
   start();run(23);check(!state.reason,'before threshold');
   check(step({total:40,dropped:40}).reason==='재생 시간이 멈춰 있습니다','all dropped');
   check(!step({total:41,dropped:40}).reason,'quality recovery');
   run(24,{total:41,dropped:40,time:1});check(state.reason,'recurrence');
   start();run(23);check(step({time:1}).reason==='영상 프레임 진행을 확인할 수 없습니다','clock alone');
   for(const reset of [{visible:false},{seeking:true},{following:false},{playing:false},{rate:0},{ready:2}]){
    start();run(23);step(reset);step();check(!state.reason&&!state.elapsed,'reset');
   }
   for(const wait of [{preparing:true,playing:false,seeking:true,following:false},{ready:2},{paused:true}]){
    start(wait);run(29,wait);check(!state.reason,'before wait threshold');
    check(step(wait).reason,'waiting');check(!step().reason,'wait recovery');
   }
   start();run(22);step({},4000);check(state.elapsed===11000&&state.gaps===1&&state.maxGap===4000,'visible gap');
   run(2);check(state.reason,'gap did not erase time');
   const none={callbacks:null,total:null,dropped:null};
   start(none);run(32,none);check(!state.reason,'no signals');
   start({callbacks:null});run(24,{callbacks:null});check(state.reason,'quality alone');
   start();run(22);step({callbacks:1,media:1});check(step({callbacks:2,media:1.1}).elapsed===0,'callback recovery');
   start();run(22);step({callbacks:1,media:1});check(step({callbacks:1,media:2}).reason,'stale callback');
   for(const invalid of [{total:19,dropped:19},{total:21,dropped:22},{total:21,dropped:19},{total:NaN},{total:20.5},{callbacks:null}]){
    start();run(23);check(!step(invalid).reason,'discontinuity');
   }
   start();run(23);check(!step({},-1).elapsed,'clock reversal');
  });
  // ripple.js releases focus outside dialogs. Check the return call, including a vanished opener.
  const trackFocus=()=>{const original=HTMLElement.prototype.focus;window.returns=[];
   HTMLElement.prototype.focus=function(...args){
    if(this.id==='videoNotice'||this.matches('#replayDownload>summary'))returns.push(this.id||'summary');
    return original.apply(this,args);
   };
  };
  const mobile=await browser.newPage({hasTouch:true,isMobile:true,viewport:{width:320,height:844},reducedMotion:'reduce'});
  await mobile.addInitScript(trackFocus);mobile.on('pageerror',e=>errors.push(e.message));await mobile.route('https://rv.test/**',serve);
  await mobile.goto('https://rv.test/view/test/');await mobile.waitForFunction(()=>!loading&&v.readyState>=3&&v.src.startsWith('blob:'));
  for(const theme of ['dark','light'])for(const width of [320,360,390,412,768]){
   await mobile.emulateMedia({colorScheme:theme});await mobile.setViewportSize({width,height:844});
   await mobile.waitForTimeout(120);
   const cases=[[false,0,true],[true,0,true]];
   if(width<=412)for(const lines of [1,2])for(const map of [false,true])cases.push([false,lines,map]);
   for(const [fullscreen,lines,map] of cases){
    if(fullscreen)await mobile.evaluate(()=>document.querySelector('.camera-panel').requestFullscreen());
    await mobile.evaluate(({fullscreen,map})=>{
     document.body.classList.toggle('hud-idle',fullscreen);
     for(const id of ['videoDriveHud','videoGap','videoGearRow','miciFace','recordedTime'])$(id).hidden=false;
     $('recordedTime').textContent='12:34:56';
     $('videoMap').hidden=!map;$('videoStage').classList.toggle('has-video-map',map);
     $('videoNotice').hidden=true;
    },{fullscreen,map});
    await mobile.waitForTimeout(120);
    const layout=await mobile.evaluate(({lines,original})=>{
     const status=$('overlayStatus');
     status.replaceChildren();
     if(original)status.textContent='카메라 보정·센서 정보가 없어 겹쳐 표시할 수 없습니다.';
     else if(lines===2)status.append('카메라 보정',document.createElement('br'),'정보 없음');
     else if(lines)status.append('카메라 보정');
     const stage=$('videoStage'),button=$('videoNotice'),box=e=>e.getBoundingClientRect();
     const old=box(stage);button.hidden=false;
     const b=box(button),area=box(stage);
     const collisions=[...stage.querySelectorAll('.video-title,#nextLog,#miciFace,#recordedTime,.video-gap,.video-tools,.video-hud,#videoMap')].filter(el=>{
      const r=box(el);return getComputedStyle(el).visibility!=='hidden'&&Math.min(r.right,b.right)>Math.max(r.left,b.left)&&Math.min(r.bottom,b.bottom)>Math.max(r.top,b.top);
     }).map(e=>[e.id||e.className,box(e).toJSON()]);
     const lum=c=>c.match(/[\d.]+/g).slice(0,3).map(Number).reduce((s,n,i)=>{const x=n/255;return s+[.2126,.7152,.0722][i]*(x<=.03928?x/12.92:((x+.055)/1.055)**2.4)},0);
     const style=getComputedStyle(button),a=lum(style.color),z=lum(style.backgroundColor);
     const x=b.x+b.width/2,y=b.y+b.height/2;
     return {x,y,hit:button.contains(document.elementFromPoint(x,y)),statusHeight:box(status).height,collisions,b:b.toJSON(),contrast:(Math.max(a,z)+.05)/(Math.min(a,z)+.05),fits:b.width>=44&&b.height>=44&&b.top>=area.top&&b.bottom<=area.bottom&&b.left>=area.left&&b.right<=area.right&&old.width===area.width&&old.height===area.height};
    },{lines,original:width===320&&lines===2&&!map});
    if(lines)assert.equal(layout.statusHeight,lines===1?30.5:47);
    assert(layout.hit&&!layout.collisions.length&&layout.fits&&layout.contrast>=4.5,JSON.stringify({width,theme,fullscreen,lines,map,layout}));
    await mobile.touchscreen.tap(layout.x,layout.y);
    await mobile.locator('#videoDiagnosis[open]').waitFor();
    assert(await mobile.locator('#videoDiagnosis').evaluate(d=>d.open&&d.scrollWidth<=d.clientWidth&&d.getBoundingClientRect().bottom<=innerHeight&&[...d.querySelectorAll('button')].every(b=>b.offsetHeight>=44&&b.offsetWidth>=44)));
    await mobile.evaluate(hide=>{returns.length=0;if(hide)$('videoNotice').hidden=true},fullscreen);
    await mobile.locator('#diagnosisClose').tap();
    await mobile.waitForFunction(id=>returns.includes(id),fullscreen?'summary':'videoNotice');
    if(fullscreen)await mobile.evaluate(()=>document.exitFullscreen());
   }
  }
  await mobile.close();
  const live=await browser.newPage({viewport:{width:1280,height:920}});await live.addInitScript(trackFocus);live.on('pageerror',e=>errors.push(e.message));
  const colour=fs.readFileSync('tests/fixtures/ui-review-colour.mp4');
  const cameras=Object.fromEntries(Object.entries(videos).map(([key,v])=>[key,{...v,duration:4,frames:80}]));
  const sample={...data,route:'PRIVATE-ROUTE',key:'PRIVATE-KEY',video:cameras.front,videos:cameras,duration:4.2,frames:Array.from({length:85},(_,i)=>({...data.frames[0],id:i,t:i/20}))};
  let requests=0;
  await live.route('https://rv.test/**',route=>{
   requests++;
   const path=new URL(route.request().url()).pathname;
   if(path.endsWith('/data'))return route.fulfill({json:sample});
   if(path.endsWith('/video')){
    const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
    if(!range)return route.fulfill({body:colour,contentType:'video/mp4',headers:{'Accept-Ranges':'bytes'}});
    const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),colour.length-1):colour.length-1;
    return route.fulfill({status:206,body:colour.subarray(start,end+1),contentType:'video/mp4',headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${colour.length}`}});
   }
   return serve(route);
  });
  await live.addInitScript(()=>{if(location.pathname!=='/view/private-id/')return;localStorage.setItem('roadviewer-video-keep-last','1');localStorage.setItem('roadviewer-video-last-source','front')});
  await live.context().grantPermissions([],{origin:'https://rv.test'});
  await live.goto('https://rv.test/view/private-id/');
  await live.waitForFunction(()=>!loading&&v.src.startsWith('blob:')&&v.readyState>=3);
  const saved=()=>live.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([key])=>key.startsWith('roadviewer-video'))));
  const original=await saved();
  const diagnose=async()=>{
   await live.locator('#replayDownload>summary').click();await live.locator('#videoDiagnosisButton').click();
   await live.locator('#videoDiagnosis[open]').waitFor();
  };
  await live.evaluate(()=>{$('speed').value='0.25';$('speed').dispatchEvent(new Event('change'));toggle()});
  await live.waitForFunction(()=>v.currentTime>3&&playing);
  assert(await live.evaluate(()=>v.playbackRate===.25&&videoSource==='front'&&!$('videoOverlay').hidden&&$('videoNotice').hidden&&Math.abs(t-v.currentTime)<.15&&v.getVideoPlaybackQuality().totalVideoFrames>20));
  await live.evaluate(()=>{document.addEventListener('click',e=>{
   if(e.target.dataset.source)window.clickTime=t;
   if(e.target.id==='videoDiagnosisButton')window.opened={callbacks:frameCount,total:v.getVideoPlaybackQuality().totalVideoFrames};
  },true)});
  const count=requests;
  await diagnose();
  const summary=await live.locator('#diagnosisSummary').textContent();
  assert.match(summary,/front · blob/);assert.doesNotMatch(summary,/PRIVATE|private-id|https|blob:|Mozilla/);
  assert(await live.evaluate(()=>playing&&!v.paused&&opened.callbacks>10&&$('diagnosisSummary').textContent.includes('→ '+opened.total+' · droppedVideoFrames')&&$('diagnosisSummary').textContent.includes('→ '+opened.callbacks+'회')));
  await live.locator('#diagnosisCopy').click();
  await live.waitForFunction(()=>$('diagnosisCopyStatus').textContent.includes('캡처'));
  assert.equal(requests,count,'diagnosis makes no requests');
  await live.keyboard.press('Escape');await live.evaluate(()=>setTime(.8));await live.waitForFunction(()=>!v.seeking);
  await diagnose();
  for(const source of ['qcamera','front','front']){
   await live.locator('#diagnosisActions [data-source="'+source+'"]').click();
   await live.waitForFunction(source=>videoSource===source&&playing&&!v.paused&&!v.seeking&&v.readyState>=3,source);
   assert(await live.evaluate(()=>Math.abs(t-clickTime)<.15&&Math.abs(t-data.video.start-v.currentTime)<.15&&v.playbackRate===.25));
   assert.deepEqual(await saved(),original);
   await diagnose();
  }
  await live.evaluate(()=>{returns.length=0});await live.keyboard.press('Escape');await live.waitForFunction(()=>returns.includes('summary'));
  await live.evaluate(()=>{pause();setTime(1)});
  await live.waitForFunction(()=>!v.seeking&&v.src.startsWith('blob:')&&v.readyState>=3);
  await diagnose();await live.locator('#diagnosisActions [data-source=qcamera]').click();
  await live.waitForFunction(()=>!loading&&videoSource==='qcamera'&&v.src.startsWith('blob:')&&!v.seeking&&v.readyState>=3&&Math.abs(v.currentTime-.9)<.05);
  assert(await live.evaluate(()=>!playing&&t===1));assert.deepEqual(await saved(),original);
  await live.evaluate(record=>{recentNotice=record},recorded);
  await live.goto('https://rv.test/view/next/');await live.waitForFunction(()=>!loading&&videoSource==='front');
  await diagnose();assert.doesNotMatch(await live.locator('#diagnosisSummary').textContent(),/최근 안내 당시/);
  // Decode the same real MP4 twice and collect completed intervals while the overlay is moving.
  await live.keyboard.press('Escape');
  for(const worker of [false,true]){
   await live.evaluate(()=>{pause();setTime(.2);v.playbackRate=1});
   await live.waitForFunction(()=>!v.seeking&&v.readyState>=3);
   if(worker){
    await diagnose();await live.locator('#overlayCompare').click();
    await live.waitForFunction(()=>overlayPlayback.ready||overlayPlayback.failure);
    assert.equal(await live.evaluate(()=>overlayPlayback.failure),'');
    await live.keyboard.press('Escape');
   }
   await live.evaluate(()=>toggle());
   await live.waitForFunction(()=>v.currentTime>1.7);
   const sample=await live.evaluate(()=>{
    const c=$('workerOverlay').hidden?$('videoOverlay'):$('workerOverlay');
    const tmp=document.createElement('canvas');tmp.width=c.width;tmp.height=c.height;
    const g=tmp.getContext('2d');g.drawImage(c,0,0);
    const result={path:c.id,pixels:g.getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v),stats:overlayStats.snapshot(),summary:overlayPlayback.summary()};
    pause();return result;
   });
   console.log('overlay sample',JSON.stringify(sample));
   assert.equal(sample.path,worker?'workerOverlay':'videoOverlay');
   assert(sample.pixels&&sample.stats?.shown>1&&sample.stats.p95>0&&sample.stats.callbacks>0);
  }
  await diagnose();
  const both=await live.locator('#diagnosisSummary').textContent();
  assert.match(both,/기존 방식 · [\d.]+초[\s\S]*별도 스레드 · [\d.]+초/);
  assert.doesNotMatch(both,/PRIVATE|private-id|https|blob:|Mozilla|미측정(?:초|회|ms|배속)/);
  await live.locator('#overlayCompare').click();
  assert.deepEqual(await saved(),original);
  await live.close();
  assert.deepEqual(errors,[]);
  console.log('PASS: progress sequences, preparation warning, 320/360/390/412/768 touch and fullscreen in both themes, native 0.25x frames, temporary recovery, settings unchanged');
  console.log('PASS: front preference, per-connection default quality (phones, tablets, Android Wi-Fi, desktop), keep the last chosen camera across logs, independent clocks, paused/playing switches, wide projection/cache/metadata guard, failure fallback, legacy qcamera, storage-checking retry, Drive failure message');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
