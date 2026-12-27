const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
// Cluster lane code (ADRV_0x161 LANELINE_LEFT/RIGHT): own-lane lines take the sent colour and shape, dashed lines
// break into dashes that move with the distance travelled, the raw code is listed, and the setting turns it off.
(async()=>{
 const browser=require('./browser-helpers.cjs').keepControls(await chromium.launch({headless:true}));
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
   const {hostname,pathname:p}=new URL(route.request().url());
   if(hostname!=='rv.test')return route.abort();
   if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
   if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
   if(p.endsWith('/video'))return route.fulfill({body:fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),contentType:'video/mp4'});
   // The replay loads vehicle data in the background for the event track; none here.
   if(p.endsWith('/telemetry'))return route.fulfill({status:404,json:{error:'차량 정보 없음'}});
   if(p.endsWith('/data'))return route.fulfill({json:{route:'lane',key:'lane',duration:2,warnings:[
    '지원하지 않는 새 로그 이벤트 3개를 건너뛰었습니다.',
    '로그 파일 끝이 압축 완료 전에 끊겨 완전한 메시지 1200건까지만 복구했습니다.',
    '로그 파일 끝의 미완성 메시지를 제외하고 완전한 메시지 1200건까지만 복구했습니다.',
    'qcamera 영상 끝단 정리 적용: 영상 1199프레임 / 로그 1198프레임 중 1198프레임만 유지 (원본 파일 보존)',
    'fcamera.hevc 영상 끝단 정리 적용: 영상 1200프레임 / 로그 1198프레임 중 1198프레임만 유지 (원본 파일 보존)',
    'ecamera.hevc 영상 끝단 정리 적용: 영상 1200프레임 / 로그 1198프레임 중 1198프레임만 유지 (원본 파일 보존)',
    '다른 경고',
   ],video:{start:0,duration:2},
    frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[],liveTracksValid:false,overlay:{lanes:[],edges:[],path:[],markers:[]}}]}});
   const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
   return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.woff2')?'font/woff2':name.endsWith('.png')?'image/png':'image/svg+xml'});
  });
  await page.goto('https://rv.test/view/one/');await page.waitForFunction(()=>!document.getElementById('play').disabled);
  assert.deepEqual(await page.evaluate(()=>data.warnings),['다른 경고'],'old skipped-event and truncated-segment salvage warnings are not shown');
  assert.deepEqual(await page.evaluate(()=>{const el=document.getElementById('warnings');return {hidden:el.hidden,text:el.textContent,display:getComputedStyle(el).display}}),{hidden:false,text:'다른 경고',display:'block'},'non-salvage warning still renders on the player');
  // Salvage/EOF recovery warnings alone hide the yellow banner completely; mixed with real playback failures, only failures show.
  {
   const checkBanner=async(id,warnings)=>{
    const p2=await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'});
    try{
     p2.on('pageerror',e=>errors.push(e.message));
     await p2.route('**/*',route=>{
      const {hostname,pathname:p}=new URL(route.request().url());
      if(hostname!=='rv.test')return route.abort();
      if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
      if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
      if(p.endsWith('/video'))return route.fulfill({body:fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),contentType:'video/mp4'});
      if(p.endsWith('/telemetry'))return route.fulfill({status:404,json:{error:'차량 정보 없음'}});
      if(p.endsWith('/data'))return route.fulfill({json:{route:id,key:id,duration:2,warnings,video:{start:0,duration:2},
       frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[],liveTracksValid:false,overlay:{lanes:[],edges:[],path:[],markers:[]}}]}});
      const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
      return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.woff2')?'font/woff2':name.endsWith('.png')?'image/png':'image/svg+xml'});
     });
     await p2.goto(`https://rv.test/view/${id}/`);await p2.waitForFunction(()=>!document.getElementById('play').disabled);
     return await p2.evaluate(()=>{const el=document.getElementById('warnings');return {warnings:data.warnings,hidden:el.hidden,text:el.textContent,display:getComputedStyle(el).display}});
    }finally{await p2.close()}
   };
   const salvageOnly=await checkBanner('salvage-only',[
    '로그 파일 끝이 압축 완료 전에 끊겨 완전한 메시지 1200건까지만 복구했습니다.',
    'qcamera 영상 끝단 정리 적용: 영상 1199프레임 / 로그 1198프레임 중 1198프레임만 유지 (원본 파일 보존)',
    'fcamera.hevc 영상 끝단 정리 적용: 영상 1200프레임 / 로그 1198프레임 중 1198프레임만 유지 (원본 파일 보존)',
   ]);
   assert.deepEqual(salvageOnly,{warnings:[],hidden:true,text:'',display:'none'},'salvage-only warnings hide the yellow banner completely');
   const mixed=await checkBanner('salvage-mixed',[
    '로그 파일 끝의 미완성 메시지를 제외하고 완전한 메시지 850건까지만 복구했습니다.',
    'ecamera.hevc 영상 끝단 정리 적용: 영상 900프레임 / 로그 850프레임 중 850프레임만 유지 (원본 파일 보존)',
    'fcamera.hevc 영상 준비 실패: invalid stream',
    '재생 가능한 영상이 없어 도로 형태만 표시합니다.',
   ]);
   assert.deepEqual(mixed.warnings,['fcamera.hevc 영상 준비 실패: invalid stream','재생 가능한 영상이 없어 도로 형태만 표시합니다.'],'real playback failures remain when mixed with salvage notices');
   assert.equal(mixed.hidden,false,'mixed banner stays visible');
   assert.equal(mixed.text,'fcamera.hevc 영상 준비 실패: invalid stream\n재생 가능한 영상이 없어 도로 형태만 표시합니다.','mixed banner displays only real playback failures');
   assert.notEqual(mixed.display,'none','mixed banner is rendered');
   assert.deepEqual(await page.evaluate(()=>filterPlayerWarnings([
    '',
    '   ',
    null,
    'qcamera 영상 준비 실패: resource (disk_full): 공간 부족 (이전 변환 결과 유지)',
    'front 영상이 끝단 정리되었으나 기존 저장된 fcamera.mp4가 있어 이전 변환 결과를 유지합니다.',
    'qcamera 영상 끝단 정리 적용: 영상 10프레임 / 로그 9프레임 중 9프레임만 유지 (원본 파일 보존)',
   ])),[
    'qcamera 영상 준비 실패: resource (disk_full): 공간 부족 (이전 변환 결과 유지)',
    'front 영상이 끝단 정리되었으나 기존 저장된 fcamera.mp4가 있어 이전 변환 결과를 유지합니다.',
   ],'blank entries are dropped while kept-previous and failure warnings are preserved');
  }
  const fixture=require('./fixtures/overlay-geometry.json')[0].frame;
  const geometry=await page.evaluate(frame=>{
   const at=(road,odometer)=>buildReplayOverlay({...frame,ccncRoad:road,odometer},frame.overlay.geometry).laneDashBands;
   const dashed=at({laneLeft:8,laneRight:4},0),moved=at({laneLeft:10,laneRight:6},2);
   const first=bands=>bands[1][0][0].find(Boolean);
   return {count:dashed[1]?.length,right:dashed[2],others:[dashed[0],dashed[3]],moved:JSON.stringify(moved[1])!==JSON.stringify(dashed[1]),none:at(undefined,0).every(b=>b===null)&&at({laneLeft:14,laneRight:2},0).every(b=>b===null)};
  },fixture);
  assert(geometry.count>=3,'dashed left line is split into dashes');assert.equal(geometry.right,null,'solid line stays one ribbon');
  assert.deepEqual(geometry.others,[null,null],'only the own-lane lines are marked');assert(geometry.moved,'dashes move with distance travelled');assert(geometry.none);
  // Drawn colours: yellow left line on the video and in the road view; nothing yellow when the setting is off.
  const yellow=()=>page.evaluate(()=>['videoOverlay','road'].map(id=>{const c=document.getElementById(id),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=0;i<d.length;i+=4)if(d[i+3]>40&&d[i]>200&&d[i+1]>110&&d[i+1]<190&&d[i+2]<110)n++;return n}));
  await page.evaluate(frame=>{
   const f=data.frames[0];Object.assign(f,{lp:[.2,.9,.9,.2],lanes:[[[0,-5.4],[60,-5.4]],[[0,-1.8],[60,-1.8]],[[0,1.8],[60,1.8]],[[0,5.4],[60,5.4]]],ccncRoad:{laneLeft:8,laneRight:4},gap:2});
   f.overlay={...frame.overlay,geometry:{...frame.overlay.geometry,lanes:frame.overlay.geometry.lanes}};data.frames[0].cameraInfo=frame.cameraInfo;
   expandReplayData({frames:[f]});render();
  },fixture);
  // The opening frames take a value their messages had not sent yet from the first frame that has it within 0.25 s.
  {const r=await page.evaluate(()=>{const f=expandReplayData({frames:[{t:.05,ccncRoad:null,gap:null,roadSignals:null},{t:.1,ccncRoad:{laneLeft:4},gap:null,roadSignals:null},{t:.2,ccncRoad:{laneLeft:8},gap:3,roadSignals:null},{t:.4,ccncRoad:null,gap:2,roadSignals:{acceleration:1}}]}).frames;
    return f.map(x=>[x.ccncRoad?.laneLeft??null,x.gap,x.roadSignals?.acceleration??null])});
   assert.deepEqual(r,[[4,3,null],[4,3,null],[8,3,null],[null,2,1]],'leading frames filled from the first value within 0.25 s, never later and never inside the log')}
  const on=await yellow();assert(on[0]>0,'orange line on the video');assert(on[1]>0,'orange line in the road view');
  // The own-lane cards carry a piece of the line: dashed white in 차선 1, solid orange in 차선 2, named for screen readers.
  assert.deepEqual(await page.evaluate(()=>[laneLineLeft,laneLineRight].map(el=>[el.hidden,el.dataset.type,el.style.getPropertyValue('--lane'),getComputedStyle(el,'::before').backgroundImage.startsWith('repeating-linear-gradient'),el.getAttribute('aria-label'),el.parentElement.querySelector('.boundary-index').textContent])),[[false,'dashed','#eef3f8',true,'왼쪽 차선 흰색 점선','차선 1'],[false,'solid','#ff9f43',false,'오른쪽 차선 주황 실선','차선 2']]);
  // Following-distance setting (frame.gap): four cells, as many lit as the level; just above the bottom controls while they
  // show and down in the corner when they fade; off by its setting, and absent for logs converted without the value.
  {const gap=()=>page.evaluate(()=>{const c=document.getElementById('videoGap'),r=c.getBoundingClientRect(),s=document.getElementById('videoStage').getBoundingClientRect(),t=document.querySelector('.video-tools').getBoundingClientRect();
    return {hidden:c.hidden,lit:c.querySelectorAll('.is-on').length,cells:c.children.length,label:c.getAttribute('aria-label'),left:Math.round(r.left-s.left),fromBottom:Math.round(s.bottom-r.bottom),aboveTools:Math.round(t.top-r.bottom)}});
   let g=await gap();assert.deepEqual([g.hidden,g.cells,g.lit,g.label],[false,4,2,'차간 거리 2단계 (4단계 중)']);
   assert.deepEqual([g.left,g.aboveTools],[12,8],'rides above the bottom controls '+JSON.stringify(g));
   await page.evaluate(()=>document.body.classList.add('hud-idle'));g=await gap();assert.equal(g.fromBottom,12,'settles into the corner when the controls fade '+JSON.stringify(g));
   await page.evaluate(()=>{document.body.classList.remove('hud-idle');data.frames[0].gap=4;render()});assert.equal((await gap()).lit,4);
   await page.evaluate(()=>{document.getElementById('gapLevel').click()});assert.equal((await gap()).hidden,true,'the setting turns it off');
   await page.evaluate(()=>{document.getElementById('gapLevel').click();data.frames[0].gap=null;render()});assert.equal((await gap()).hidden,true,'no value in the log: nothing shown');
   await page.evaluate(()=>{data.frames[0].gap=2;render()})}
  // The lower HUD reads the selected frame, including sparse fields and explicit resets.
  {const original=await page.evaluateHandle(()=>data.frames);
   await page.evaluate(()=>{
    const frame=data.frames[0];
    const changes=[
     {},
     {drivingMode:1,gearShifter:'drive',gearStep:5,evModeActive:true,evModeValid:true},
     {},
     {drivingMode:2,gearShifter:'reverse',gearStep:2},
     {drivingMode:3,gearShifter:'drive',gearStep:4,evModeActive:false},
     {drivingMode:4,gearShifter:'sport',gearStep:3,evModeActive:true,evModeValid:false},
     {drivingMode:0,gearShifter:'unknown',gearStep:0},
     {drivingMode:99,gearShifter:'manumatic',gearStep:1},
     {gearShifter:'drive',gearStep:12},
     {gearShifter:'drive',gearStep:32767},
     {gearShifter:'drive',gearStep:32766}
    ];
    data.gearAvailable=data.evModeAvailable=true;
    data.frames=expandReplayData({frames:changes.map((change,i)=>({...frame,t:i/10,...change}))}).frames;
   });
   assert(await page.evaluate(async()=>{await document.fonts.ready;return document.fonts.check('650 16.5px "Pretendard Variable"')}));
   const hudAt=time=>page.evaluate(time=>{
    setTime(time,false);
    const c=$('videoGap'),gear=$('videoGear'),ev=$('videoEv');
    const textStyle=e=>{const style=getComputedStyle(e);return [style.color,style.opacity,style.fontWeight,style.textShadow,style.webkitTextStrokeWidth,style.filter,style.borderTopWidth]};
    return {
     bars:[...c.children].map(e=>{const style=getComputedStyle(e);return [style.backgroundColor,style.opacity]}),
     gear:!gear.checkVisibility()?null:[...gear.children].map(e=>[e.textContent,...textStyle(e)]),
     gearPositions:[...gear.children,ev].map(e=>e.getBoundingClientRect().left),
     step:$('videoGearStep').checkVisibility()?textStyle($('videoGearStep')):null,
     ev:!ev.checkVisibility()?null:[ev.dataset.active,...textStyle(ev)],
     visible:$('videoDriveHud').checkVisibility()
    };
   },time);
   const white='rgb(255, 255, 255)',orange='rgb(255, 178, 87)',green='rgb(91, 227, 174)',emptyBar=[white,'0.35'];
   const modes=[white,'rgba(0, 255, 0, 0.784)','rgba(0, 255, 0, 0.784)','rgba(255, 165, 0, 0.784)',white,'rgba(255, 0, 0, 0.784)',white,white,white,white,white];
   const gearStates=[[],['D','D5'],['D','D5'],['R','R'],['D','D4'],['D','S3'],[],['D','M1'],['D','D12'],['D','D32'],['D','D32']];
   const sharedShadow='rgba(0, 0, 0, 0.55) 0px 0px 3px',textEffects=[sharedShadow,'0px','none','0px'];
   const gearPositions=(await hudAt(0)).gearPositions;
   for(let i=0;i<modes.length;i++){
    const hud=await hudAt(i/10),active=i>=1&&i<=3,evPaint=active?[green,'1']:emptyBar;
    assert.deepEqual(hud.bars,[[modes[i],'1'],[modes[i],'1'],emptyBar,emptyBar],`gap colour at frame ${i}`);
    const [selected,text]=gearStates[i];
    assert.deepEqual(hud.gear,['P','R','N','D'].map(letter=>letter===selected?[text,letter==='R'?orange:white,'1','800',...textEffects]:[letter,...emptyBar,'650',...textEffects]),`gear text at frame ${i}`);
    assert.deepEqual(hud.gearPositions,gearPositions,`gear steps keep the slots and EV in place at frame ${i}`);
    assert.deepEqual(hud.step,selected==='D'?[white,'1','800',...textEffects]:null,`step text at frame ${i}`);
    assert.deepEqual(hud.ev,[String(active),...evPaint,'650',...textEffects],`EV text at frame ${i}`);
   }
   const layoutAt=time=>page.evaluate(time=>{
    setTime(time,false);
    const rect=el=>el.getBoundingClientRect();
    const firstBar=$('videoGap').firstElementChild,bar=rect(firstBar);
    const row=rect($('videoGearRow')),buttons=rect(document.querySelector('.video-tools'));
    const [gear,step,ev,button]=['videoGear','videoGearStep','videoEv','videoOverlayToggle'].map(id=>getComputedStyle($(id)));
    const canvas=document.createElement('canvas').getContext('2d');
    const ink=el=>{
     const style=getComputedStyle(el),range=document.createRange();
     range.selectNodeContents(el);
     const box=range.getBoundingClientRect();
     canvas.font=`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
     const glyph=canvas.measureText(el.textContent);
     return {left:box.left-glyph.actualBoundingBoxLeft,right:box.left+glyph.actualBoundingBoxRight};
    };
    const slots=[...$('videoGear').children],letters=slots.map(slot=>ink(slot.firstElementChild||slot));
    const stepEl=$('videoGearStep'),evEl=$('videoEv');
    const stepBox=rect(stepEl),evBox=rect(evEl),stepInk=stepBox.width?ink(stepEl):null;
    const lastRight=stepInk?stepInk.right:letters[3].right;
    let baselineDelta,stepGap,previousStepGap,previousEvPosition;
    if(stepInk){
     const baseline=el=>{
      const marker=document.createElement('span');
      marker.style.cssText='display:inline-block;width:0;height:0;vertical-align:baseline';
      el.append(marker);
      const y=rect(marker).top;
      marker.remove();
      return y;
     };
     baselineDelta=baseline(stepEl)-baseline($('videoGearLetter'));
     stepGap=stepInk.left-letters[3].right;
     // Compare with 2.0.18 at the same font size and viewport.
     stepEl.style.insetInlineStart='calc(100% + .125em)';
     stepEl.style.bottom='.15em';
     previousStepGap=ink(stepEl).left-letters[3].right;
     const previousEvBox=rect(evEl);
     previousEvPosition=[previousEvBox.left,previousEvBox.top];
     stepEl.style.removeProperty('inset-inline-start');
     stepEl.style.removeProperty('bottom');
    }
    return {rowBelowBars:row.top>bar.bottom,rowAboveControls:row.bottom<buttons.top,
     leftEdgeDelta:bar.left-letters[0].left,barShadow:getComputedStyle(firstBar).boxShadow,
     sizes:[gear,step,ev,button].map(style=>parseFloat(style.fontSize)),slotWidths:slots.map(slot=>rect(slot).width),
     gaps:letters.slice(1).map((letter,i)=>letter.left-letters[i].right),evGap:ink(evEl).left-lastRight,
     baselineDelta,stepGap,previousStepGap,evPosition:[evBox.left,evBox.top],previousEvPosition,
     stepOverflow:step.overflow,stepBeforeEv:stepBox.right<evBox.left&&lastRight+3<ink(evEl).left,
     gearLabel:$('videoGear').getAttribute('aria-label')};
   },time);
   const layout=await layoutAt(.4);
   assert(layout.rowBelowBars&&layout.rowAboveControls,'bars, gear and buttons occupy three rows');
   assert(Math.abs(layout.leftEdgeDelta)<.5,`first bar aligns with the visible P: ${layout.leftEdgeDelta}px`);
   assert.equal(layout.barShadow,sharedShadow+' 0px','the bars use the same shadow as the letters');
   const [gearSize,stepSize,evSize,buttonSize]=layout.sizes;
   assert(gearSize>=16.5&&gearSize<=19.5&&gearSize>buttonSize,'the gear text is larger than the overlay button text');
   assert(Math.abs(stepSize/gearSize-.48)<.01,'the gear step is small');
   assert(layout.slotWidths.every(width=>width===layout.slotWidths[0]),'all four gear slots have equal widths');
   for(const time of [.1,.3,.4,.5]){
    const {gaps,evGap,baselineDelta,stepGap,previousStepGap,stepBeforeEv,evPosition,previousEvPosition}=await layoutAt(time);
    const gearGap=gaps.reduce((total,gap)=>total+gap,0)/gaps.length;
    assert(Math.max(...gaps)-Math.min(...gaps)<.14*gearSize,`gear letters look evenly spaced at ${time}: ${gaps}`);
    if(time===.3){
     assert(evGap-layout.evGap<stepSize,`the empty step slot reserves about one digit: ${evGap-layout.evGap}px`);
    }else{
     assert(stepGap>0&&stepBeforeEv,'the gear step sits to the right of the letter, clear of EV');
     assert(Math.abs(baselineDelta/gearSize-.15)<.02,`the step baseline sits about .15em below the letter at ${time}: ${baselineDelta}px`);
     if(time!==.5)assert(Math.abs(stepGap/previousStepGap-.5)<.2,`the D-to-step gap is about half its previous size: ${stepGap}px vs ${previousStepGap}px`);
     assert.deepEqual(evPosition,previousEvPosition,'moving the gear step keeps EV in place');
     assert(Math.abs(evGap/gearGap-1.5)<.35,`EV spacing is about 1.5 times the gear spacing at ${time}: ${evGap/gearGap}`);
    }
   }
   for(const [time,raw] of [[.8,12],[.9,32767],[1,32766]]){
    const step=await layoutAt(time);
    assert.equal(step.stepOverflow,'visible','the step shadow is free to paint outside the step box');
    assert(step.stepBeforeEv,'the two-digit step and its shadow stay clear of EV');
    assert.equal(step.gearLabel,`기어 D${raw}`,'the accessible label keeps the full step');
   }
   assert.equal(evSize,gearSize,'EV and gear text use the same size');
   await page.evaluate(()=>$('videoOverlayToggle').click());
   assert.equal((await hudAt(.1)).visible,false,'overlay toggle hides the lower HUD');
   await page.evaluate(()=>{ $('videoOverlayToggle').click();delete data.evModeAvailable });
   assert.equal((await hudAt(.1)).ev,null,'no valid EV signal in the log hides EV text');
   await page.evaluate(()=>{delete data.gearAvailable;data.evModeAvailable=true});
   const evOnly=await hudAt(.1);
   assert.deepEqual([evOnly.gear,evOnly.ev],[null,['true',green,'1','650',...textEffects]],'EV still shows in logs without gear data');
   await page.evaluate(frames=>{delete data.evModeAvailable;data.frames=frames;setTime(0,false)},original);
   const legacy=await hudAt(0);
   assert.deepEqual([legacy.bars[0],legacy.gear,legacy.ev],[[white,'1'],null,null],'old replays keep the white bars');
   assert.equal(await page.evaluate(()=>document.querySelector('.video-tools').getBoundingClientRect().top-$('videoGap').getBoundingClientRect().bottom),8,'without a gear row the bars stay at their original height');
   await original.dispose();
  }
  // Path chevrons carry the drive state. Radial gradients on the video overlay come only from the chevrons: their count says
  // whether chevrons were drawn, their colour stops which tint they had.
  {const chevrons=()=>page.evaluate(()=>{const stops=[],original=CanvasRenderingContext2D.prototype.createRadialGradient;let count=0;
    CanvasRenderingContext2D.prototype.createRadialGradient=function(...args){const g=original.apply(this,args);if(this.canvas.id==='videoOverlay'){count++;const add=g.addColorStop.bind(g);g.addColorStop=(at,color)=>{stops.push(color);add(at,color)}}return g};
    try{render()}finally{CanvasRenderingContext2D.prototype.createRadialGradient=original}return {count,stops}});
   const tinted=(r,rgb)=>r.stops.some(c=>c.startsWith(`rgba(${rgb},`));
   const wasPath=await page.evaluate(()=>{const box=document.getElementById('modelPath'),was=box.checked;if(!was)box.click();return was});
   let r=await chevrons();assert(r.count>0,'chevrons on the model path');assert(!tinted(r,'255,178,87'),'plain teal by default');
   // Longitudinal control off (vehicle data): no chevrons. Not loaded (404 here): no opinion, drawn.
   assert.equal(await page.evaluate(()=>window.rvControlState(0)),null,'no vehicle data: unknown');
   const withControl=state=>page.evaluate(state=>{window.rvControlState=()=>state},state);
   await page.evaluate(()=>{window.__control=window.rvControlState});
   await withControl({on:false,at:null});r=await chevrons();assert.equal(r.count,0,'no chevrons while longitudinal control is off');
   // Switching on: they appear from the nearest outwards. Switching off: they go from the farthest in.
   await withControl({on:true,at:null});const all=(await chevrons()).count;
   const at=await page.evaluate(()=>t);
   await withControl({on:true,at:at-.1});const early=(await chevrons()).count;
   await withControl({on:true,at:at-.4});const later=(await chevrons()).count;
   assert(early>0&&early<later&&later<=all,`switching on: the nearest first (${early} < ${later} <= ${all})`);
   await withControl({on:false,at:at-.1});const leaving=(await chevrons()).count;
   await withControl({on:false,at:at-.5});const left=(await chevrons()).count;
   assert(leaving>left&&leaving<=all,`switching off: the farthest go first (${left} < ${leaving} <= ${all})`);
   await withControl({on:false,at:at-1.2});assert.equal((await chevrons()).count,0,'switched off a second ago: gone');
   await page.evaluate(()=>{window.rvControlState=window.__control});
   // Slowing down: amber from the apex.
   await page.evaluate(()=>{data.frames[0].roadSignals={acceleration:-3}});r=await chevrons();assert(tinted(r,'255,178,87'),'amber at a hard deceleration');
   await page.evaluate(()=>{data.frames[0].roadSignals={acceleration:.5}});r=await chevrons();assert(!tinted(r,'255,178,87'),'no amber while speeding up');
   // Lead well inside the target following distance: still drawn (up to 1 m short of the lead).
   await page.evaluate(()=>{const f=data.frames[0];f.ccncRoad={...f.ccncRoad,target:1,distance:20};f.gapTarget=40;overlayGeometryCache.clear()});  // the lead's distance mark is part of the cached geometryr=await chevrons();assert(r.count>0,'lead inside the target: chevrons');
   await page.evaluate(()=>{data.frames[0].gapTarget=12});r=await chevrons();assert(r.count>0,'lead beyond the target: chevrons');
   // No cluster TARGET (longitudinal control off) but an FF car: the path (and its chevrons) still end at that car.
   {const count=async ff=>{await page.evaluate(ff=>{const f=data.frames[0];f.ccncRoad={...f.ccncRoad,target:0,distance:0};f.ccncTargets=ff?[{slot:'FF',x:ff,y:0}]:[];overlayGeometryCache.clear()},ff);return (await chevrons()).count};
    const open=await count(null),near=await count(8);assert(near>0&&near<open,`FF car without TARGET cuts the path (${near} < ${open})`);
    await page.evaluate(()=>{const f=data.frames[0];f.ccncRoad={...f.ccncRoad,target:1,distance:20};delete f.ccncTargets;overlayGeometryCache.clear()})}
   await page.evaluate(()=>{const f=data.frames[0];f.ccncRoad={laneLeft:8,laneRight:4};delete f.gapTarget;delete f.roadSignals;overlayGeometryCache.clear();render()});
   // Blinker morph progress: up over 0.9 s after the blinker comes on, back down over 1.2 s after it goes off (a gap under
   // 0.25 s still counts as on); without motion it switches at once. The arrows keep their 6-point outline.
   const morphAt=()=>page.evaluate(()=>{const frames=[0,.25,.5,.75,1].map(t=>({t,valid:true,roadSignals:{blinkerRight:true}})).concat([1.25,1.5,2,2.5].map(t=>({t,valid:true,roadSignals:{blinkerRight:false}})));
    const at=time=>{const k=frames.findIndex(f=>f.t>time),i=k<0?frames.length-1:Math.max(0,k-1);return +blinkerMorph(frames,i,time,'blinkerRight').toFixed(2)};
    return [at(0),at(.45),at(.95),at(1.1),at(1.85),at(2.6),+blinkerMorph(frames,3,.75,'blinkerLeft').toFixed(2),blinkerArrows(1,0,900,300).map(a=>a.length).join()]});
   assert.deepEqual(await morphAt(),[1,1,1,1,0,0,0,'6,6,6'],'reduced motion: switches at once');
   await page.emulateMedia({reducedMotion:'no-preference'});
   try{const moving=await morphAt();assert.deepEqual(moving,[0,.5,1,1,.5,0,0,'6,6,6'],'blinker morph '+JSON.stringify(moving));
    // Switched back mid-way, the arrows turn round where they are: the progress never jumps between samples (at most one
    // 50 ms step of rise or fall), and the movement keeps its start and its kind (so the same chevrons and the same curve).
    const turns=await page.evaluate(()=>{
     const run=on=>{const frames=Array.from({length:81},(_,k)=>({t:k*.05,valid:true,roadSignals:{blinkerRight:on(k*.05)}}));
      return frames.map((f,i)=>blinkerMorphState(frames,i,f.t,'blinkerRight'))};
     const check=states=>{let jump=0,flips=0;for(let i=1;i<states.length;i++){const a=states[i-1],b=states[i];jump=Math.max(jump,Math.abs(b.progress-a.progress));
      if(a.progress>0&&a.progress<1&&b.progress>0&&b.progress<1&&(a.settling!==b.settling||a.start!==b.start))flips++}return {jump:+jump.toFixed(3),flips}};
     const quick=run(t=>t<.5||(t>=.85&&t<1.6)),again=run(t=>t<1.5||t>=2.05);
     return {quick:check(quick),again:check(again),dipped:Math.min(...quick.slice(10,20).map(s=>s.progress))>0,turned:again.slice(36,46).some(s=>s.settling&&s.progress>.6)&&again.slice(36,46).some((s,i,a)=>i&&s.settling&&s.progress>a[i-1].progress)&&again[60].progress===1};
    });
    assert(turns.quick.jump<=.06&&turns.quick.flips===0&&turns.dipped,'on, off, on again: arrows turn round '+JSON.stringify(turns));
    assert(turns.again.jump<=.06&&turns.again.flips===0&&turns.turned,'formed, off, on again: the settling turns back up '+JSON.stringify(turns))}finally{await page.emulateMedia({reducedMotion:'reduce'})}
   if(!wasPath)await page.evaluate(()=>document.getElementById('modelPath').click())}
  await page.evaluate(()=>{document.getElementById('laneMarking').click()});const off=await yellow();assert.deepEqual(off,[0,0],'setting off restores the default lanes');
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('roadviewer-display-preferences')).checks.laneMarking),false,'setting is remembered');
  assert.deepEqual(errors,[]);
  console.log('PASS: cluster LANELINE codes on video and road view, moving dashes, raw codes, setting, old warnings hidden, path chevron states');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
