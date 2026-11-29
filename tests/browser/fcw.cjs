const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {settleLayout:settle}=require('./browser-helpers.cjs');

(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const runCase=async(viewport,label,dataPayload,checkOverlap)=>{
   const page=await browser.newPage({viewport}),errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   const times=Array.from({length:61},(_,i)=>i*.5);
   const telemetry={
    duration:30,
    maxGap:.6,
    streams:{
     carState:{times,values:{steeringPressed:times.map(()=>false),gasPressed:times.map(()=>false),brakePressed:times.map(()=>false)}},
     carControl:{times,values:{enabled:times.map(()=>true),latActive:times.map(()=>true),longActive:times.map(()=>true)}}
    }
   };
   await page.route('https://rv.test/**',route=>{
    const p=new URL(route.request().url()).pathname;
    if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
    if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
    if(p.endsWith('/telemetry'))return route.fulfill({json:telemetry});
    if(p.endsWith('/data'))return route.fulfill({json:dataPayload});
    if(p.endsWith('/video')){
     const body=fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4');
     const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
     if(range){
      const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),body.length-1):body.length-1;
      return route.fulfill({status:206,body:body.subarray(start,end+1),contentType:'video/mp4',headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${body.length}`}});
     }
     return route.fulfill({body,contentType:'video/mp4',headers:{'Accept-Ranges':'bytes'}});
    }
    const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
    return route.fulfill({
     body:fs.readFileSync('roadviewer/app/web/'+name),
     contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.png')?'image/png':'image/svg+xml'
    });
   });
   await page.goto('https://rv.test/view/fcw-test/');
   await page.waitForFunction(()=>!document.getElementById('play').disabled);
   await settle(page);

   if(dataPayload.fcwEvents?.length){
    await page.waitForFunction(()=>document.querySelector('#eventTrack .event-fcw'));
    assert.equal(await page.locator('#fcwMarkers .fcw-marker').count(),1,`${label}: timeline fcw marker`);
    if(viewport.width>=720)assert.equal(await page.locator('#legendFcw').isVisible(),true,`${label}: fcw legend visible`);
    else assert.equal(await page.locator('#legendFcw').evaluate(el=>el.hidden),false,`${label}: fcw legend unhidden`);
    assert.equal(await page.locator('#fcwSummary').isVisible(),true,`${label}: roadView fcw summary visible`);
    assert.match(await page.locator('#eventTrack').getAttribute('aria-label'),/FCW 1회/,`${label}: eventTrack aria-label mentions FCW`);
    // Inactive before FCW
    assert.equal(await page.locator('#videoFcw').isHidden(),true,`${label}: hidden at t=0`);
    assert.equal(await page.locator('#videoFcwAmbient').evaluate(el=>el.classList.contains('is-active')),false,`${label}: ambient inactive at t=0`);
    // Jump via timeline marker
    await page.locator('#fcwMarkers .fcw-marker').first().click();
    await settle(page);
    const jumpedT=await page.evaluate(()=>t);
    assert(Math.abs(jumpedT-10)<.15,`${label}: clicking fcw marker seeks to start (got ${jumpedT})`);
    assert.equal(await page.locator('#videoFcw').isVisible(),true,`${label}: visible during FCW`);
    assert.equal(await page.locator('#videoFcwAmbient').isVisible(),true,`${label}: 4-edge ambient visible during FCW`);
    const ambientStyle=await page.locator('#videoFcwAmbient').evaluate(el=>{
     const cs=getComputedStyle(el);
     return {active:el.classList.contains('is-active'),pe:cs.pointerEvents,grad:el.style.getPropertyValue('--fcw-grad'),beam:el.style.getPropertyValue('--fcw-beam'),bg:cs.backgroundImage,shadow:cs.boxShadow};
    });
    assert.equal(ambientStyle.active,true,`${label}: ambient .is-active set`);
    assert.equal(ambientStyle.pe,'none',`${label}: ambient pointer-events none`);
    assert(parseFloat(ambientStyle.grad)>0,`${label}: ambient --fcw-grad computed`);
    assert(parseFloat(ambientStyle.beam)>=1&&parseFloat(ambientStyle.beam)<=5,`${label}: ambient --fcw-beam clamped 1..5px`);
    assert.equal(await page.locator('#videoFcwTitle').textContent(),'브레이크! · 추돌 위험',`${label}: alert text1/text2 shown`);
    assert.equal(await page.locator('#videoFcwSub').textContent(),'FCW',`${label}: FCW badge shown`);
    if(checkOverlap){
     const rects=await page.evaluate(()=>{
      const r=id=>{const el=document.getElementById(id)||document.querySelector(id);if(!el||el.hidden)return null;const b=el.getBoundingClientRect();return b.width>0&&b.height>0?{left:b.left,right:b.right,top:b.top,bottom:b.bottom}:null};
      return {fcw:r('videoFcw'),title:r('.video-title'),hud:r('.video-hud'),gap:r('videoDriveHud')};
     });
     const overlaps=(a,b)=>a&&b&&a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
     assert.equal(overlaps(rects.fcw,rects.title),false,`${label}: videoFcw must not overlap .video-title`);
     assert.equal(overlaps(rects.fcw,rects.hud),false,`${label}: videoFcw must not overlap .video-hud`);
     assert.equal(overlaps(rects.fcw,rects.gap),false,`${label}: videoFcw must not overlap #videoDriveHud`);
    }
    // Inactive after FCW
    await page.evaluate(()=>setTime(15));
    assert.equal(await page.locator('#videoFcw').isHidden(),true,`${label}: hidden after FCW`);
    assert.equal(await page.locator('#videoFcwAmbient').evaluate(el=>el.classList.contains('is-active')),false,`${label}: ambient inactive after FCW`);
    await page.waitForFunction(()=>getComputedStyle(document.getElementById('videoFcwAmbient')).visibility==='hidden');
    // Jump via roadView summary button
    await page.locator('#fcwSummary .fcw-jump').first().click();
    assert.equal(await page.locator('#videoFcw').isVisible(),true,`${label}: summary jump activates FCW`);
    assert.equal(await page.locator('#videoFcwAmbient').evaluate(el=>el.classList.contains('is-active')),true,`${label}: summary jump activates ambient`);
   }else{
    assert.equal(await page.locator('#fcwMarkers .fcw-marker').count(),0,`${label}: no markers on legacy data`);
    assert.equal(await page.locator('#legendFcw').isHidden(),true,`${label}: legend hidden on legacy data`);
    assert.equal(await page.locator('#fcwSummary').isHidden(),true,`${label}: summary hidden on legacy data`);
    assert.equal(await page.locator('#videoFcw').isHidden(),true,`${label}: HUD hidden on legacy data`);
    assert.equal(await page.locator('#videoFcwAmbient').isHidden(),true,`${label}: ambient hidden on legacy data`);
   }
   assert.deepEqual(errors,[],`${label}: no page errors`);
   await page.close();
  };

  const frames=Array.from({length:61},(_,i)=>{
   const t=i*.5;
   const f={t,id:i,valid:true,egoSpeedKph:54.2,lanes:[],edges:[],lp:[],es:[],leads:[],liveTracksValid:false,gap:2,drivingMode:1,gearShifter:'drive',gearStep:5,evModeActive:true,evModeValid:true};
   if(t>=10&&t<=12){
    f.fcw=true;
    f.fcwSources=['longitudinalPlan','onroadEvents','selfdriveState'];
    f.fcwAlert={text1:'브레이크!',text2:'추돌 위험',type:'fcw/permanent',status:'critical'};
   }
   return f;
  });
  const fcwData={
   route:'FCW test',
   key:'fcw-v1',
   duration:30,
   logStart:0,
   logEnd:30,
   warnings:[],
   gearAvailable:true,
   evModeAvailable:true,
   video:{start:0,duration:30},
   fcwEvents:[{start:10,end:12,ticks:5,planTicks:5,alertText1:'브레이크!',alertText2:'추돌 위험',alertType:'fcw/permanent',alertStatus:'critical',sources:['longitudinalPlan','onroadEvents','selfdriveState']}],
   frames
  };
  await runCase({width:1440,height:900},'desktop-fcw',fcwData,true);
  await runCase({width:390,height:844},'mobile-fcw',fcwData,true);

  const legacyData={
   route:'Legacy no-FCW test',
   key:'legacy-v1',
   duration:30,
   logStart:0,
   logEnd:30,
   warnings:[],
   video:{start:0,duration:30},
   frames:Array.from({length:11},(_,i)=>({t:i*3,id:i,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[],liveTracksValid:false}))
  };
  await runCase({width:1280,height:800},'legacy-compat',legacyData,false);
 }finally{await browser.close()}
})();
