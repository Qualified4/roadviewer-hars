const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {settleLayout:settle}=require('./browser-helpers.cjs');

const started=Date.parse('2026-12-13T08:24:18Z')/1000;

function makeFrame(t,id,egoSpeedKph,roadLimit,extra={}){
 const f={
  t,id,egoSpeedKph,valid:true,
  steering:{angle:-1.4,pressed:false,active:true,torque:.1,scale:1,color:[0,255,0],state:'active',lane:true,critical:false},
  position:[[0,0],[20,0]],lanes:[[[0,-3],[20,-3]],[[0,-1.8],[20,-1.8]],[[0,1.8],[20,1.8]],[[0,3],[20,3]]],
  laneY0:[-3,-1.8,1.8,3],lp:[.8,.9,.9,.8],edges:[[[0,-4],[20,-4]],[[0,4],[20,4]]],edgeY0:[-4,4],es:[.2,.2],
  leads:[],selected:null,radarTargets:[],liveTracks:[],liveTracksValid:false,liveTracksDeltaMs:null,
  ccncTargets:null,ccncRearTargets:null,ccncRoad:null,roadSignals:null,gap:2,gapTarget:null,cameraInfo:null,overlay:null,
  ...extra
 };
 if(roadLimit)f.roadLimit=roadLimit;
 return f;
}

const dataPayload={
 route:'000004a7--ba686c151d / 구간 21',
 duration:16,
 logStart:0,
 logEnd:16,
 timelineStartedAt:started,
 video:{duration:16,frames:320,width:1928,height:1208,start:0},
 videos:{front:{duration:16,frames:320,width:1928,height:1208,start:0}},
 defaultVideo:'front',
 warnings:[],
 counts:{modelV2:8},
 fcwEvents:[{start:11.5,end:12.5,ticks:2,alertText1:'브레이크!',alertText2:'추돌 위험',alertType:'fcw',alertStatus:'critical'}],
 frames:[
  makeFrame(0,1,68.0,null),
  makeFrame(2,2,68.2,{limit:70,distM:320,camType:'fixed',source:'carrotNavi'}),
  makeFrame(4,3,78.0,{section:true,limit:80,avgKph:74,source:'stockNavi'}),
  makeFrame(5,4,78.1,{section:true,limit:80,avgKph:74,source:'stockNavi'}),
  makeFrame(6,5,86.0,{section:true,limit:80,avgKph:84,distM:1,source:'stockNavi'}),
  makeFrame(8,6,77.5,{section:true,limit:80,avgKph:74,distM:1200,source:'carrotNavi'}),
  makeFrame(10,7,28.0,{schoolZone:true,limit:30,source:'stockNavi'}),
  makeFrame(12,8,78.0,{section:true,limit:80,avgKph:74,source:'stockNavi'},{fcw:true,fcwAlert:{text1:'브레이크!',text2:'추돌 위험',type:'fcw',status:'critical'}}),
  makeFrame(14,9,96.0,{limit:100,distM:400,camType:'fixed',source:'carrotNavi'}),
 ]
};

const overlaps=(a,b)=>!!(a&&b&&a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top);

(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const viewports=[
   {name:'desktop-1440x810',width:1440,height:810,mobile:false},
   {name:'fold8-unfolded-820x900',width:820,height:900,mobile:false},
   {name:'fold8-cover-390x844',width:390,height:844,mobile:true},
  ];
  for(const vp of viewports){
   const page=await browser.newPage({
    viewport:{width:vp.width,height:vp.height},
    timezoneId:'Asia/Seoul',
    isMobile:vp.mobile,
    hasTouch:vp.mobile,
   }),errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   await page.route('https://rv.test/**',route=>{
    const p=new URL(route.request().url()).pathname;
    if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
    if(p==='/api/logs')return route.fulfill({json:{logs:[{id:'rl-test',name:dataPayload.route,status:'ready',uploaded:started,started_at:started}]}});
    if(p.endsWith('/telemetry'))return route.fulfill({json:{duration:16,maxGap:1,streams:{}}});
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
     contentType:name.endsWith('.woff2')?'font/woff2':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.png')?'image/png':'image/svg+xml'
    });
   });

   await page.goto('https://rv.test/view/rl-test/');
   await page.waitForFunction(()=>!document.getElementById('play').disabled);
   await settle(page);

   const hud=page.locator('#roadLimitHud');
   const val=page.locator('#roadLimitValue');
   const sub=page.locator('#roadLimitSub');

   // Frame 0: idle -> hidden
   assert.equal(await hud.isHidden(),true,`${vp.name}: hidden when no roadLimit`);

   // Frame 1 (t=2): fixed speed camera
   await page.evaluate(()=>setTime(2));
   assert.equal(await hud.isVisible(),true,`${vp.name}: camera visible`);
   assert.equal(await hud.getAttribute('data-kind'),'camera',`${vp.name}: camera kind`);
   assert.equal(await val.textContent(),'70',`${vp.name}: camera limit`);
   assert.equal(await sub.textContent(),'고정 · 320m',`${vp.name}: camera sub`);

   // Keep the camera label constant while varying only the speed digits.
   const samples=await page.evaluate(async()=>{
    await document.fonts.ready;
    const speed=document.querySelector('#egoSpeed'),original=speed.textContent;
    const box=q=>document.querySelector(q).getBoundingClientRect().toJSON();
    const range=document.createRange();
    const rows=['0.0','9.8','95.8','102.3','199.9','888.8'].map(value=>{
     speed.textContent=value;
     range.selectNodeContents(speed);
     return {value,sign:box('.road-limit-sign'),hud:box('#roadLimitHud'),speed:box('.ego-speed'),
      digits:box('#egoSpeed'),text:range.getBoundingClientRect().toJSON(),unit:box('.ego-speed span'),
      steer:box('#steeringStatus'),clock:box('#recordedTime')};
    });
    speed.textContent=original;
    return rows;
   });
   const typography=await page.evaluate(()=>{
    const family=q=>getComputedStyle(document.querySelector(q)).fontFamily.split(',')[0].replaceAll('"','');
    return {loaded:[...document.fonts].filter(f=>f.status==='loaded').map(f=>f.family).sort(),
     body:family('body'),time:family('#time'),frame:family('#frame'),sign:family('#roadLimitValue')};
   });
   assert.deepEqual(typography,{loaded:['Inter','JetBrains Mono','Pretendard Variable'],
    body:'Inter',time:'JetBrains Mono',frame:'JetBrains Mono',sign:'Pretendard Variable'});
   const offset=await val.evaluate(e=>{
    const sign=e.parentElement.getBoundingClientRect(),digits=e.getBoundingClientRect();
    return [(digits.left+digits.right-sign.left-sign.right)/2,(digits.top+digits.bottom-sign.top-sign.bottom)/2];
   });
   console.log(vp.name,'cap box offset',offset);
   assert(offset.every(n=>Math.abs(n)<=0.5),vp.name+' centred sign digits');
   const xs=samples.map(row=>row.sign.x);
   console.log(vp.name,'speed/sign x',samples.map(row=>[row.value,row.sign.x]));
   assert(Math.max(...xs)-Math.min(...xs)<=0.5,`${vp.name}: sign drift ${xs}`);
   for(const row of samples){
    const label=`${vp.name} ${row.value} km/h`;
    assert.equal(row.speed.width,samples[0].speed.width,`${label}: stable speed width`);
    assert(row.text.left>=row.digits.left-0.5&&row.text.right<=row.digits.right+0.5,`${label}: digits fit`);
    assert(row.hud.right<=row.text.left&&row.text.right<=row.unit.left,`${label}: sign, speed and unit separated`);
    for(const other of [row.steer,row.clock]){
     assert(!overlaps(row.speed,other)&&!overlaps(row.hud,other),`${label}: clear of steering and clock`);
    }
   }

   // Style invariants: tabular-nums, no text-shadow, no neon box-shadow, Pretendard SemiBold (600)
   const style=await page.evaluate(()=>{
    const sign=getComputedStyle(document.getElementById('roadLimitSign'));
    const valStyle=getComputedStyle(document.getElementById('roadLimitValue'));
    const pill=getComputedStyle(document.getElementById('roadLimitSub'));
    const wrap=getComputedStyle(document.getElementById('roadLimitHud'));
    return {tnum:wrap.fontVariantNumeric,signShadow:sign.textShadow,signBox:sign.boxShadow,pillShadow:pill.textShadow,signWeight:sign.fontWeight,valWeight:valStyle.fontWeight,signDigits:document.getElementById('roadLimitSign').dataset.digits||null};
   });
   assert.match(style.tnum,/tabular-nums/,`${vp.name}: tabular-nums enabled`);
   assert.equal(style.signShadow,'none',`${vp.name}: no text-shadow on sign`);
   assert.equal(style.signBox,'none',`${vp.name}: no box-shadow/glow on sign`);
   assert.equal(style.pillShadow,'none',`${vp.name}: no text-shadow on pill`);
   assert.equal(style.signWeight,'600',`${vp.name}: sign font-weight is SemiBold 600`);
   assert.equal(style.valWeight,'600',`${vp.name}: sign value inherits font-weight 600`);
   assert.equal(style.signDigits,null,`${vp.name}: 2-digit limit has no data-digits=3`);

   // Frame 2 (t=4): section speed normal
   await page.evaluate(()=>setTime(4));
   assert.equal(await hud.getAttribute('data-kind'),'section',`${vp.name}: section kind`);
   assert.equal(await hud.getAttribute('data-over'),null,`${vp.name}: section normal not over`);
   assert.equal(await val.textContent(),'80',`${vp.name}: section limit`);
   assert.equal(await sub.textContent(),'평균 74',`${vp.name}: section avg without 1m`);

   // Frame 3 (t=5): identical roadLimit -> 0 DOM mutations
   const mutations=await page.evaluate(()=>{
    let count=0;
    const obs=new MutationObserver(list=>{count+=list.length});
    obs.observe(document.getElementById('roadLimitHud'),{subtree:true,childList:true,attributes:true,characterData:true});
    setTime(5);
    obs.disconnect();
    return count;
   });
   assert.equal(mutations,0,`${vp.name}: identical roadLimit performs 0 DOM writes`);

   // Frame 4 (t=6): section speed over limit + 1m omitted
   await page.evaluate(()=>setTime(6));
   assert.equal(await hud.getAttribute('data-over'),'true',`${vp.name}: section over warning tone`);
   assert.equal(await sub.textContent(),'평균 84',`${vp.name}: 1m distance must not render`);

   // Frame 5 (t=8): external navi section remaining distance
   await page.evaluate(()=>setTime(8));
   assert.equal(await sub.textContent(),'평균 74 · 1.2km',`${vp.name}: external navi distM shown`);

   // Frame 6 (t=10): school zone
   await page.evaluate(()=>setTime(10));
   assert.equal(await hud.getAttribute('data-kind'),'school-zone',`${vp.name}: school-zone kind`);
   assert.equal(await val.textContent(),'30',`${vp.name}: school-zone limit`);
   assert.equal(await sub.textContent(),'보호구역',`${vp.name}: school-zone sub`);

   // Frame 8 (t=14): 3-digit limit (100) sets data-digits="3" and shrinks font-size
   await page.evaluate(()=>setTime(14));
   const d3=await page.evaluate(()=>{
    const sign=document.getElementById('roadLimitSign');
    return {digits:sign.dataset.digits||null,fs:parseFloat(getComputedStyle(sign).fontSize),text:document.getElementById('roadLimitValue').textContent};
   });
   assert.equal(d3.text,'100',`${vp.name}: 3-digit limit text`);
   assert.equal(d3.digits,'3',`${vp.name}: 3-digit sets data-digits=3`);
   assert(d3.fs<=(vp.mobile?10.5:15.5),`${vp.name}: 3-digit font-size shrunk (got ${d3.fs})`);

   // Overlap check at t=4 (with recordedTime visible) and t=12 (with FCW banner visible)
   for(const tSec of [4,12]){
    await page.evaluate(s=>setTime(s),tSec);
    await settle(page);
    const rects=await page.evaluate(()=>{
     const box=q=>{
      const el=document.querySelector(q);
      if(!el||el.hidden)return null;
      const cs=getComputedStyle(el);
      if(cs.visibility==='hidden'||cs.display==='none')return null;
      const b=el.getBoundingClientRect();
      return b.width>0&&b.height>0?{left:b.left,right:b.right,top:b.top,bottom:b.bottom}:null;
     };
     return {
      stage:box('#videoStage'),
      rl:box('#roadLimitHud'),
      speed:box('.ego-speed'),
      steer:box('#steeringStatus'),
      clock:box('#recordedTime'),
      fcw:box('#videoFcw'),
      title:box('.video-title'),
     };
    });
    assert(rects.rl,`${vp.name} t=${tSec}: roadLimitHud must have non-zero rect`);
    assert(rects.rl.left>=rects.stage.left&&rects.rl.right<=rects.stage.right,`${vp.name} t=${tSec}: inside stage horizontally`);
    assert(rects.rl.right<=rects.speed.left+1,`${vp.name} t=${tSec}: placed to the left of speed HUD`);
    assert.equal(overlaps(rects.rl,rects.speed),false,`${vp.name} t=${tSec}: no overlap with ego-speed`);
    assert.equal(overlaps(rects.rl,rects.steer),false,`${vp.name} t=${tSec}: no overlap with steering`);
    assert.equal(overlaps(rects.rl,rects.clock),false,`${vp.name} t=${tSec}: no overlap with recordedTime`);
    assert.equal(overlaps(rects.rl,rects.fcw),false,`${vp.name} t=${tSec}: no overlap with FCW banner`);
    assert.equal(overlaps(rects.rl,rects.title),false,`${vp.name} t=${tSec}: no overlap with video-title`);
   }

   // Minimap 60% hit area geometry & 40% fade pass-through check (collapsed #videoMap)
   if(vp.name==='desktop-1440x810'||vp.name==='fold8-cover-390x844'){
    const hitInfo=await page.evaluate(()=>{
     const stage=document.getElementById('videoStage'),mini=document.getElementById('videoMap');
     stage.classList.add('has-video-map');
     mini.hidden=false;
     mini.classList.remove('is-large','no-room');
     const mb=mini.getBoundingClientRect();
     const open=mini.querySelector('.video-map-open');
     open.hidden=false;
     const ob=open.getBoundingClientRect();
     // Point inside left 40% fade area (20% from left, 35% from top: outside top-right 60%×60% hit box and clear of bottom overlays/grip)
     const fadeX=mb.left+mb.width*0.20;
     const fadeY=mb.top+mb.height*0.35;
     const fadeEl=document.elementFromPoint(fadeX,fadeY);
     // Point inside top-right 60% area (80% from left, 45% from top)
     const hitX=mb.left+mb.width*0.80;
     const hitY=mb.top+mb.height*0.45;
     const hitEl=document.elementFromPoint(hitX,hitY);
     return {
      wRatio:ob.width/mb.width,
      hRatio:ob.height/mb.height,
      topDiff:Math.abs(ob.top-mb.top),
      rightDiff:Math.abs(ob.right-mb.right),
      fadePassesThrough:!!fadeEl&&!mini.contains(fadeEl),
      hitIsOpen:hitEl===open,
      fadeX,fadeY,hitX,hitY,
     };
    });
    assert(Math.abs(hitInfo.wRatio-0.6)<0.02,`${vp.name}: minimap open width is 60% (got ${hitInfo.wRatio})`);
    assert(Math.abs(hitInfo.hRatio-0.6)<0.02,`${vp.name}: minimap open height is 60% (got ${hitInfo.hRatio})`);
    assert(hitInfo.topDiff<1&&hitInfo.rightDiff<1,`${vp.name}: minimap open anchored to top-right`);
    assert.equal(hitInfo.fadePassesThrough,true,`${vp.name}: bottom-left 40% fade passes through to video stage`);
    assert.equal(hitInfo.hitIsOpen,true,`${vp.name}: top-right 60% hits .video-map-open`);

    // Verify tapping bottom-left 40% fade toggles HUD idle while playing (and does not expand minimap)
    await page.evaluate(()=>{
     document.getElementById('play').dataset.playing='true';
     document.body.classList.add('hud-awake');
     document.body.classList.remove('hud-idle');
    });
    await settle(page);
    const fadePt=await page.evaluate(()=>{
     const mb=document.getElementById('videoMap').getBoundingClientRect();
     return {x:mb.left+mb.width*0.20,y:mb.top+mb.height*0.35};
    });
    if(vp.mobile)await page.touchscreen.tap(fadePt.x,fadePt.y);
    else await page.mouse.click(fadePt.x,fadePt.y);
    const afterFade=await page.evaluate(()=>({
     large:document.getElementById('videoMap').classList.contains('is-large'),
     idle:document.body.classList.contains('hud-idle'),
    }));
    assert.equal(afterFade.large,false,`${vp.name}: clicking fade area must not expand minimap`);
    assert.equal(afterFade.idle,true,`${vp.name}: clicking fade area passes tap to video stage`);
   }

   assert.deepEqual(errors,[],`${vp.name}: no page errors`);
   await page.close();
  }
  console.log('road_limit_hud.cjs: all 3 viewports + minimap 60% hit checks passed');
 }finally{
  await browser.close();
 }
})();
