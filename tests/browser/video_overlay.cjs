const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
(async()=>{
 const browser=require('./browser-helpers.cjs').keepControls(await chromium.launch({headless:true}));
 try{
  // Road-map colours are asserted with the dark screen mode's palette (the original colours).
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce',colorScheme:'dark'}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.abort());
  await page.route('https://rv.test/**',route=>{
   const p=new URL(route.request().url()).pathname;
   if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
   if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
   if(p.endsWith('/video'))return route.fulfill({body:fs.readFileSync((process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4')),contentType:'video/mp4'});
   // The replay loads vehicle data in the background for the event track; none here.
   if(p.endsWith('/telemetry'))return route.fulfill({status:404,json:{error:'차량 정보 없음'}});
   if(p.endsWith('/data'))return route.fulfill({json:{route:'test',key:'overlay',duration:2,warnings:[],video:{start:0,duration:2},frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[],liveTracksValid:false,overlay:{lanes:[],edges:[],path:[[.5,.6],[.5,.9]],markers:[]}}]}});
   const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
   return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.woff2')?'font/woff2':name.endsWith('.png')?'image/png':'image/svg+xml'});
  });
  await page.route('https://rv.test/view/one/',route=>route.fulfill({body:fs.readFileSync('roadviewer/app/web/index.html'),contentType:'text/html'}));
  await page.goto('https://rv.test/view/one/');
  await page.waitForFunction(()=>!document.getElementById('play').disabled);
  await page.waitForFunction(()=>v.videoWidth&&!v.seeking);
  await page.evaluate(async()=>{
   await document.fonts.ready;
   for(const id of ['lanes','edges','laneMarking','ccncRoad','modelPath','ccncTargets','vehicleBoxes','boxLabels','bsdWalls','bsdLabels','targetLabels','distanceLabels'])$(id).checked=true;
   data.frames=Array.from({length:41},(_,i)=>{
    const line=y=>[4,6,9,14,25,40,60].map(x=>[x,y+i*.01+x*x*.0003,1.22]);
    const f={id:i,t:i*.05,valid:true,lp:[1,1,1,1],es:[.1,.2],lanes:[],edges:[],leads:[],egoSpeedKph:40,odometer:6.5+i*.2,
     roadSignals:{blindspotLeft:true,blinkerRight:true},fcw:i>=3,ccncRoad:{laneLeft:8,laneRight:10,target:1,distance:14+i*.1},
     ccncTargets:[{slot:i<4?'FF':'LF',detect:4,x:14+i*.1,y:0,yRel:0,trackId:4}]};
    f.overlay=buildReplayOverlay(f,{basis:[[.5,.5,1],[.85,0,0],[0,1.5,0]],height:1.22,lanes:[-3,-1,1,3].map(line),edges:[line(-2),line(2)],position:line(0).map(([x,y])=>[x,y,0])});
    return f;
   });
   window.readOverlay=c=>{
    const copy=document.createElement('canvas');copy.width=c.width;copy.height=c.height;
    const ctx=copy.getContext('2d');ctx.drawImage(c,0,0);
    return ctx.getImageData(0,0,c.width,c.height).data;
   };
   setTime(0);
  });
  await page.waitForFunction(()=>!v.seeking);
  const differences=[];
  // Exercise fractional letterboxing, then a pixel-aligned 16:9 stage. Keep all
  // failures until the end so a raster mismatch cannot mask lifecycle regressions.
  const capture=()=>page.locator('#videoStage').screenshot();
  for(const time of [0,.1125,.125,.1375,.12499,.12501,.2,.55,.75,.875]){
   if(time===.75){
    await page.setViewportSize({width:384,height:844});
    await page.waitForFunction(()=>$('videoOverlay').width===384);
    await page.emulateMedia({reducedMotion:'no-preference'});
   }
   if(time===.875){
    await page.evaluate(()=>{videoSource='wide';for(const f of data.frames)f.overlay.wide=true});
    await page.evaluate(()=>document.querySelector('.camera-panel').requestFullscreen());
    await page.waitForFunction(()=>document.fullscreenElement&&$('videoOverlay').height===$('videoStage').clientHeight);
   }
   await page.evaluate(time=>{
    t=time;idx=nearest(time);
    window.scene=overlayAt(data.frames[idx],idx,t);
    renderVideoOverlay(scene,true);
    window.expected=readOverlay($('videoOverlay'));
    if(!expected.some(x=>x))throw Error('empty reference');
   },time);
   const original=await capture();
   assert.equal(await page.locator('#overlayCompare').count(),1,'worker comparison control');
   await page.evaluate(()=>$('overlayCompare').click());
   await page.waitForFunction(()=>overlayPlayback.ready||overlayPlayback.failure);
   assert.equal(await page.evaluate(()=>overlayPlayback.failure),'');
   const seq=await page.evaluate(()=>renderVideoOverlay(scene,true,performance.now()));
   await page.waitForFunction(seq=>overlayPlayback.presented===seq,seq);
   const diff=await page.evaluate(()=>{
    const c=$('workerOverlay'),a=readOverlay(c);
    let pixels=0,max=0,first=null;
    for(let i=0;i<a.length;i+=4){
     let d=0;for(let j=i;j<i+4;j++)d=Math.max(d,Math.abs(a[j]-expected[j]));
     if(d){pixels++;max=Math.max(max,d);first??=[i/4%c.width,Math.floor(i/4/c.width)]}
    }
    return {pixels,max,first,length:a.length-expected.length,hidden:c.hidden,unused:$('videoOverlay').width};
   });
   assert.equal(diff.length,0);assert(!diff.hidden&&!diff.unused);
   const composite=original.equals(await capture());
   if(diff.pixels||!composite)differences.push({time,...diff,composite});
   await page.evaluate(()=>$('overlayCompare').click());
  }
  await page.evaluate(()=>{videoSource='front';return document.exitFullscreen()});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.waitForFunction(()=>!document.fullscreenElement&&$('videoOverlay').height===$('videoStage').clientHeight);
  // A worker may fail before initialization, or after a bitmap has already replaced the original surface.
  const mainVisible=()=>page.evaluate(()=>!$('videoOverlay').hidden&&$('workerOverlay').hidden&&!$('workerOverlay').width&&readOverlay($('videoOverlay')).some(x=>x));
  await page.evaluate(()=>{
   const Worker=window.Worker;
   try{window.Worker=undefined;$('overlayCompare').click()}finally{window.Worker=Worker}
  });
  assert.equal(await page.evaluate(()=>overlayPlayback.failure),'지원 안 됨');
  assert(await mainVisible());
  await page.route('**/fonts/*.woff2*',r=>r.abort());
  await page.evaluate(()=>$('overlayCompare').click());
  await page.waitForFunction(()=>overlayPlayback.failure==='글꼴 로드 실패');
  assert(await mainVisible());
  await page.unroute('**/fonts/*.woff2*');
  await page.evaluate(()=>{
   const Native=window.Worker;
   window.Worker=class extends Native{
    constructor(url){super(url);window.testWorker=this}
    postMessage(m){if(window.holdOverlay)window.held=m;else super.postMessage(m)}
    terminate(){window.terminated=true;super.terminate()}
   };
   $('overlayCompare').click();$('overlayCompare').click();$('overlayCompare').click();
  });
  await page.waitForFunction(()=>overlayPlayback.ready);
  const draw=async()=>{
   const seq=await page.evaluate(()=>renderVideoOverlay(overlayAt(data.frames[idx],idx,t),true,performance.now()));
   assert(Number.isInteger(seq));
   await page.waitForFunction(seq=>overlayPlayback.presented===seq,seq);
  };
  await draw();
  await page.evaluate(()=>document.querySelector('.camera-panel').requestFullscreen());
  await page.waitForFunction(()=>document.fullscreenElement&&$('videoOverlay').height===$('videoStage').clientHeight);
  await draw();
  await page.evaluate(()=>document.exitFullscreen());
  await page.waitForFunction(()=>!document.fullscreenElement&&$('videoOverlay').height===$('videoStage').clientHeight);
  await draw();
  assert(await page.evaluate(()=>{
   holdOverlay=true;
   const previous=overlayPlayback.presented;
   const seq=renderVideoOverlay(scene,true,performance.now());
   const surface=new OffscreenCanvas(1,1);surface.getContext('2d');const late=surface.transferToImageBitmap();
   testWorker.onmessage({data:{...held,seq:seq+10,t,bitmap:late}});
   return !late.width&&previous===overlayPlayback.presented;
  }));
  const latest=await page.evaluate(()=>{
   let last;
   for(let i=0;i<5;i++)last=renderVideoOverlay(scene,true,performance.now());
   holdOverlay=false;testWorker.postMessage(held);return last;
  });
  await page.waitForFunction(seq=>overlayPlayback.presented===seq,latest);
  await page.evaluate(()=>{holdOverlay=true;renderVideoOverlay(scene,true,performance.now());setTime(.25);holdOverlay=false;testWorker.postMessage(held)});
  await page.waitForFunction(()=>!v.seeking);
  assert(await mainVisible());
  await draw();
  await page.evaluate(()=>$('videoOverlayToggle').click());
  await page.setViewportSize({width:360,height:790});
  await page.waitForFunction(()=>$('videoOverlay').width===360);
  assert(await page.evaluate(()=>{
   $('videoOverlayToggle').click();renderVideoOverlay(data.frames[idx],false);
   return !$('workerOverlay').width&&!readOverlay($('videoOverlay')).some(x=>x);
  }));
  await page.evaluate(()=>render());
  await draw();
  await page.evaluate(()=>{terminated=false;holdOverlay=true;renderVideoOverlay(scene,true,performance.now())});
  await page.waitForFunction(()=>overlayPlayback.failure==='워커 응답 없음');
  assert(await mainVisible());assert(await page.evaluate(()=>terminated));
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await page.waitForFunction(()=>!$('play').disabled);
  const settingAction=async(selector,action)=>{
   const dialog=page.locator('#overlayHeightDialog'),opened=!(await dialog.isVisible());
   if(opened)await page.locator('#overlayHeightSettings').click();
   await page.locator(selector)[action]();
   if(opened){await page.locator('#overlayHeightClose').click();await dialog.waitFor({state:'hidden'})}
  };
  // Overlay toggle and its settings sit on the video (glass group); camera info moved to the ⋯ menu.
  assert.deepEqual(await page.locator('.overlay-tools .overlay-group>button').evaluateAll(nodes=>nodes.map(e=>e.id)),['videoOverlayToggle','overlayHeightSettings']);
  assert.equal(await page.locator('#replayDownloadMenu #cameraInfoButton').count(),1);
  assert.equal(await page.locator('#overlayHeightDialog #modelPathWidth').count(),1);
  assert.equal(await page.locator('#overlayHeightDialog #ccncBoxHelp').textContent(),'LF · FF · RF 박스는 지면에 고정됩니다. 크기는 추정값입니다.');
  assert.equal(await page.locator('#overlayStatus').textContent(),'');
  await page.locator('#overlayHeightSettings').click();
  await page.locator('#vehicleBoxes').check();// the box sliders are disabled while 차량 박스 is off
  for(const [id,changed,expected,key,saved] of [
   ['ccncBoxHeight',250,'130','roadviewer-ccnc-box-height','1.3'],
   ['ccncOpacity',80,'30','roadviewer-ccnc-opacity','0.3'],
   ['modelPathWidth',280,'186','roadviewer-path-width','1.86'],
   ['bsdHeight',250,'80','roadviewer-bsd-height','0.8']]){
   assert.equal(await page.locator('#'+id).inputValue(),expected,'first visit uses the default');
   await page.locator('#'+id).evaluate((e,value)=>{e.value=value;e.dispatchEvent(new Event('input'));e.dispatchEvent(new Event('change'))},changed);
   await page.locator('#'+id+'Reset').click();assert.equal(await page.locator('#'+id).inputValue(),expected);
   assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),saved,'reset saves default');
  }
  // Touch-scroll guard: sliders allow vertical panning, separate label wrapping, preview on input without saving,
  // revert on vertical touch scroll or pointercancel, and still commit on horizontal touch drag, mouse and keyboard.
  {const sliderMeta=await page.evaluate(()=>['ccncBoxHeight','ccncOpacity','modelPathWidth','bsdHeight','overlayHeightRange'].map(id=>{
    const input=document.getElementById(id),row=input.parentElement;
    return {id,touchAction:getComputedStyle(input).touchAction,rowTag:row.tagName,labelFor:row.querySelector('label')?.getAttribute('for')};
   }));
   for(const m of sliderMeta){
    assert.equal(m.touchAction,'pan-y',m.id+' allows vertical touch panning');
    assert.equal(m.rowTag,'DIV',m.id+' is not wrapped in a full-row <label>');
    assert.equal(m.labelFor,m.id,m.id+' keeps an associated <label>');
   }
   await page.locator('label[for="ccncBoxHeight"]').click();
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'130','clicking label text does not jump slider');
   // Preview on input does not write to localStorage until change.
   await page.locator('#ccncBoxHeight').evaluate(e=>{e.value='195';e.dispatchEvent(new Event('input',{bubbles:true}))});
   assert.equal(await page.locator('#ccncBoxHeightValue').textContent(),'1.95 m','input previews live');
   assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-ccnc-box-height')),'1.3','input alone does not persist');
   await page.locator('#ccncBoxHeightReset').click();
   // Vertical touch scroll reverts accidental jump (e.g. 0.15 m) and never persists it.
   await page.evaluate(()=>{
    const el=document.getElementById('ccncBoxHeight'),r=el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:11,pointerType:'touch',clientX:r.left+12,clientY:r.top+10}));
    el.value='15';el.dispatchEvent(new Event('input',{bubbles:true}));
    window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:11,pointerType:'touch',clientX:r.left+13,clientY:r.top+36}));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:11,pointerType:'touch',clientX:r.left+13,clientY:r.top+36}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
   });
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'130','vertical touch scroll reverts slider value');
   assert.equal(await page.locator('#ccncBoxHeightValue').textContent(),'1.30 m','vertical touch scroll reverts displayed value');
   assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-ccnc-box-height')),'1.3','vertical touch scroll does not overwrite saved value');
   // pointercancel also reverts without saving.
   await page.evaluate(()=>{
    const el=document.getElementById('ccncBoxHeight'),r=el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:12,pointerType:'touch',clientX:r.right-8,clientY:r.top+10}));
    el.value='290';el.dispatchEvent(new Event('input',{bubbles:true}));
    window.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:12,pointerType:'touch',clientX:r.right-8,clientY:r.top+20}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
   });
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'130','pointercancel reverts slider value');
   assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-ccnc-box-height')),'1.3','pointercancel does not overwrite saved value');
   // Intentional horizontal touch drag commits and saves.
   await page.evaluate(()=>{
    const el=document.getElementById('ccncBoxHeight'),r=el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:13,pointerType:'touch',clientX:r.left+40,clientY:r.top+10}));
    window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:13,pointerType:'touch',clientX:r.left+90,clientY:r.top+11}));
    el.value='215';el.dispatchEvent(new Event('input',{bubbles:true}));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:13,pointerType:'touch',clientX:r.left+90,clientY:r.top+11}));
   });
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'215','horizontal touch drag keeps value');
   assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-ccnc-box-height')),'2.15','horizontal touch drag persists value');
   // Keyboard adjustment commits and saves.
   await page.locator('#ccncBoxHeight').focus();
   await page.keyboard.press('ArrowRight');
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'220','keyboard ArrowRight increments slider');
   assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-ccnc-box-height')),'2.2','keyboard adjustment persists value');
   // Mouse drag commits and saves.
   await page.evaluate(()=>{
    const el=document.getElementById('ccncBoxHeight'),r=el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:14,pointerType:'mouse',clientX:r.left+40,clientY:r.top+10}));
    el.value='170';el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:14,pointerType:'mouse',clientX:r.left+40,clientY:r.top+10}));
   });
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'170','mouse drag updates slider');
   assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-ccnc-box-height')),'1.7','mouse drag persists value');
   await page.locator('#ccncBoxHeightReset').click();
   assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'130');
  }
  await page.locator('#vehicleBoxes').uncheck();
  await page.locator('#overlayHeightClose').click();await page.locator('#overlayHeightDialog').waitFor({state:'hidden'});

  assert.equal(await page.locator('#videoOverlayToggle').getAttribute('aria-pressed'),'true','overlay enabled by default');
  assert(await page.locator('#videoOverlay').isVisible());
  await page.locator('#videoOverlayToggle').click();
  await page.reload();await page.waitForFunction(()=>!document.getElementById('play').disabled);
  assert(await page.locator('#videoOverlay').isHidden(),'saved off preference survives reload');
  await page.locator('#videoOverlayToggle').click();
  assert(await page.locator('#videoOverlay').isVisible());
  const pixels=()=>page.evaluate(()=>{const c=document.getElementById('videoOverlay'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;return d.some((v,i)=>i%4===3&&v>0)});
  assert(await pixels());
  await page.locator('#layerMenu>summary').click();await page.locator('#modelPath').uncheck();assert(!(await pixels()));await page.keyboard.press('Escape');
  await page.evaluate(()=>{data.frames[0].leads=[{x:20,y:0,p:1}];data.frames[0].overlay.markers=[{kind:'model',index:0,point:[.5,.8],projection:[.5,.8,1]}];data.frames[0].overlay.heightDirection=[0,-1,0];document.getElementById('hideLabels').checked=true;render()});
  assert(await pixels());
  await page.evaluate(()=>{data.frames[0].leads[0].x=100;render()});assert(await pixels(),'camera markers beyond the road range remain visible');
  await page.evaluate(()=>{data.frames[0].leads[0].x=20;render()});
  const alphaAt=y=>page.evaluate(y=>{const c=document.getElementById('videoOverlay');return c.getContext('2d').getImageData(Math.floor(c.width*.5),Math.floor((c.height-c.width*90/160)/2+c.width*90/160*y),1,1).data[3]},y);
  assert(await alphaAt(.65)>0,'raised marker must connect to ground');
  await settingAction('#overlayHeight','click');
  assert.equal(await alphaAt(.65),0,'ground mode has no vertical stem');

  await settingAction('#overlayHeight','click');
  await page.locator('#overlayHeightSettings').click();
  assert(await page.locator('#overlayHeightDialog').isVisible());
  const setHeight=async cm=>page.locator('#overlayHeightRange').evaluate((e,cm)=>{e.value=cm;e.dispatchEvent(new Event('input'));e.dispatchEvent(new Event('change'))},cm);
  await setHeight(0);assert.equal(await alphaAt(.65),0);assert.equal(await page.locator('#overlayHeightValue').textContent(),'0 cm');
  await setHeight(30);assert(await alphaAt(.65)>0);
  await setHeight(200);assert.equal(await page.locator('#overlayHeightValue').textContent(),'200 cm');
  await page.locator('#overlayHeightReset').click();assert.equal(await page.locator('#overlayHeightRange').inputValue(),'60');
  await setHeight(75);
  // HARS: the dialog is hidden as soon as Escape closes it, but the app hands focus on from the dialog's close event,
  // which comes a few ms later. Wait for that event (a listener added after the app's runs after it), then read once.
  assert.equal(await page.evaluate(()=>document.activeElement.id),'overlayHeightReset','focus is inside the dialog before Escape');
  await page.evaluate(()=>{window.hcHeightDialogClosed=false;document.getElementById('overlayHeightDialog').addEventListener('close',()=>{window.hcHeightDialogClosed=true},{once:true})});
  await page.keyboard.press('Escape');await page.locator('#overlayHeightDialog').waitFor({state:'hidden'});
  await page.waitForFunction(()=>window.hcHeightDialogClosed);
  assert(await page.evaluate(()=>document.activeElement===document.body),'closing hands focus to nothing');
  // CCNC display commands have their own toggle; unknown TrackID/speed are never invented.
  assert.equal(await page.locator('#ccncTargets').isChecked(),true);
  await settingAction('#ccncTargets','uncheck');
  await page.evaluate(()=>{data.frames[0].leads=[];data.frames[0].ccncTargets=[{slot:'FF',detect:4,x:20,y:0,yRel:0}];data.frames[0].overlay.markers=[{kind:'ccnc',index:0,point:[.5,.8],projection:[.5,.8,1],box:[[.4,.8,1],[.6,.8,1],[.43,.7,1],[.57,.7,1],[.4,.5,1],[.6,.5,1],[.43,.45,1],[.57,.45,1]]}];render()});
  assert(!(await pixels()),'CCNC hidden when disabled');
  await settingAction('#ccncTargets','check');assert(await pixels(),'CCNC draws in video overlay');
  const renderedLabels=()=>page.evaluate(()=>{const labels=[],original=CanvasRenderingContext2D.prototype.fillText;CanvasRenderingContext2D.prototype.fillText=function(text,...args){labels.push({canvas:this.canvas.id,text:String(text),color:this.fillStyle});return original.call(this,text,...args)};try{render()}finally{CanvasRenderingContext2D.prototype.fillText=original}
   // Ground labels are drawn a letter at a time (each leans to the vanishing point): read consecutive letters as one label.
   return labels.reduce((out,v)=>{const last=out.at(-1);if(last?.glyphs&&v.text.length===1&&last.canvas===v.canvas&&last.color===v.color)last.text+=v.text;else out.push({...v,glyphs:v.text.length===1});return out},[])});
  assert(await page.locator('#boxLabels').isChecked(),'box labels enabled by default');
  await page.locator('#layerMenu').evaluate(d=>{d.open=true});await page.locator('#distanceLabels').check();
  for(const slot of ['LF','FF','RF']){
   await page.evaluate(slot=>{data.frames[0].ccncTargets[0].slot=slot;data.frames[0].ccncTargets[0].detect=slot==='RF'?4:3},slot);
   const labels=(await renderedLabels()).filter(v=>v.text.startsWith(slot+' ·'));
   assert.deepEqual(labels.map(v=>v.canvas).sort(),['road','videoOverlay']);
   assert(labels.every(v=>v.color===(slot==='FF'?'#8deeff':'#4aaaff')),'slot determines color independently of detect');
  }
  // 차량 박스: off by default (ground mark and label only); the box height and opacity sliders stay visible but disabled.
  assert.equal(await page.locator('#vehicleBoxes').isChecked(),false,'vehicle boxes are off by default');
  assert.deepEqual(await page.evaluate(()=>['ccncBoxHeight','ccncOpacity','ccncBoxHeightReset','ccncOpacityReset'].map(id=>document.getElementById(id).disabled)),[true,true,true,true],'box sliders disabled while boxes are off');
  {const plain=await page.evaluate(()=>{const plates=[],texts=[],original=hudLabel,context=document.getElementById('videoOverlay').getContext('2d'),fill=context.fillText;hudLabel=function(...args){if(args[0].canvas.id==='videoOverlay'&&args[1].startsWith('RF ·'))plates.push(args[7]);return original(...args)};context.fillText=function(text,...rest){if(String(text).length===1)texts.push(context.globalCompositeOperation);return fill.call(this,text,...rest)};try{render()}finally{hudLabel=original;context.fillText=fill}return [plates,texts]});
   // The ground label is drawn a letter at a time: every letter is light added to the picture.
   assert.deepEqual(plain[0],[],'without boxes the label has no plate');assert(plain[1].length>=4&&plain[1].every(op=>op==='lighter'),'without boxes the label is light on the ground: '+JSON.stringify(plain[1]))}
  const markOnly=await page.locator('#videoOverlay').evaluate(c=>c.toDataURL());
  await settingAction('#vehicleBoxes','check');assert.notEqual(await page.locator('#videoOverlay').evaluate(c=>c.toDataURL()),markOnly,'the box switch draws the box');
  assert.deepEqual(await page.evaluate(()=>['ccncBoxHeight','ccncOpacity'].map(id=>document.getElementById(id).disabled)),[false,false],'box sliders enabled with boxes');
  const boxLabelPosition=()=>page.evaluate(()=>{const calls=[],original=hudLabel,context=document.getElementById('videoOverlay').getContext('2d'),fill=context.fillText;hudLabel=function(...args){if(args[1].startsWith('RF ·'))calls.push({canvas:args[0].canvas.id,y:args[3],plain:args[7]===false});return original(...args)};/* Ground labels are written as light straight on the canvas (additive, laid on the road plane, a letter at a time), without hudLabel's plate: the first letter's place on screen. */context.fillText=function(text,x,y,...rest){if(text==='R'&&context.globalCompositeOperation==='lighter'){const m=context.getTransform();calls.push({canvas:'videoOverlay',y:(m.f+m.d*y)/devicePixelRatio,plain:true})}return fill.call(this,text,x,y,...rest)};try{render()}finally{hudLabel=original;context.fillText=fill}return calls.find(c=>c.canvas==='videoOverlay')});
  const aboveLabel=await boxLabelPosition();
  assert(!(await page.locator('#boxLabelsBelow').isChecked()));
  await settingAction('#boxLabelsBelow','check');
  const belowLabel=await boxLabelPosition();assert(belowLabel.y>aboveLabel.y);assert(belowLabel.plain,'below labels have no background or border');
  await settingAction('#boxLabelsBelow','uncheck');
  await settingAction('#boxLabels','uncheck');
  assert(!(await renderedLabels()).some(v=>v.text.startsWith('RF ·')),'both views hide box labels');assert(await pixels(),'box remains visible');
  await settingAction('#boxLabels','check');
  await page.evaluate(()=>{data.frames[0].ccncTargets[0].slot='FF';data.frames[0].ccncTargets[0].detect=4});
  await page.locator('#layerMenu').evaluate(d=>{d.open=true});await page.locator('#hideLabels').check();
  const overlayImage=()=>page.locator('#videoOverlay').evaluate(c=>c.toDataURL());
  const setBoxHeight=async value=>page.locator('#ccncBoxHeight').evaluate((e,v)=>{e.value=v;e.dispatchEvent(new Event('input'));e.dispatchEvent(new Event('change'))},value);
  await setBoxHeight(0);const flat=await overlayImage();assert(await pixels(),'zero height keeps the footprint');
  await page.evaluate(()=>{window.savedBoxDistance=data.frames[0].ccncTargets[0].x;data.frames[0].ccncTargets[0].x=100;render()});assert(await pixels(),'camera boxes beyond the road range remain visible');
  await page.evaluate(()=>{data.frames[0].ccncTargets[0].x=savedBoxDistance;render()});
  await setBoxHeight(300);assert.notEqual(await overlayImage(),flat,'box grows from its base');
  await setBoxHeight(150);
  const beforeHeight=await overlayImage();
  await settingAction('#overlayHeight','click');assert.equal(await overlayImage(),beforeHeight,'3D box ignores height toggle');
  await settingAction('#overlayHeight','click');
  const setOpacity=async value=>page.locator('#ccncOpacity').evaluate((e,v)=>{e.value=v;e.dispatchEvent(new Event('input'));e.dispatchEvent(new Event('change'))},value);
  // Box edges are 1 px lines of light, added to the picture; the far face and depth edges are dimmer.
  const boxEdges=()=>page.evaluate(()=>{const edges=[],original=CanvasRenderingContext2D.prototype.stroke;CanvasRenderingContext2D.prototype.stroke=function(){if(this.canvas.id==='videoOverlay'&&this.lineWidth===1)edges.push([this.globalAlpha,this.globalCompositeOperation,this.shadowBlur]);return original.call(this)};try{render()}finally{CanvasRenderingContext2D.prototype.stroke=original}return edges});
  await setOpacity(0);{const e=await boxEdges();assert.equal(e.filter(([a])=>a>0).length,12,'all twelve edges drawn');assert(e.every(([,mode,blur])=>mode==='lighter'&&blur===0),'additive, no shadow blur')}
  const wireframe=await overlayImage();assert(await pixels(),'zero fill keeps outlines');
  await setOpacity(100);{const a=(await boxEdges()).map(([v])=>v);assert(Math.min(...a)>0&&Math.min(...a)<Math.max(...a)*.5,'far edges dimmer, not hidden')}assert.notEqual(await overlayImage(),wireframe,'opacity changes filled faces');
  await setOpacity(45);assert.equal(await page.locator('#ccncOpacityValue').textContent(),'45%');
  await page.evaluate(()=>{data.frames[0].overlay.markers[0].box[0][2]=-.1;render()});assert(!(await pixels()),'box crossing camera near plane is omitted');
  await page.evaluate(()=>{data.frames[0].overlay.markers[0].box[0][2]=1;render()});

  await page.emulateMedia({reducedMotion:'no-preference'});
  const transitions=await page.evaluate(()=>{
   window.boxFixture=data.frames[0];
   data.frames=Array.from({length:65},(_,i)=>{const f=structuredClone(boxFixture);f.t=i*.05;if(i<2||i>=18){f.ccncTargets=[];f.overlay.markers=[]}return f});
   return [2,6,17,18,25,38].map(i=>ccncBoxTransitions(data.frames,i,data.frames[i].t).map(e=>({height:e.height,alpha:e.alpha})));
  });
  assert.equal(transitions[0][0].height,0,'new box starts flat');assert.equal(transitions[0][0].alpha,1,'a new detection is fully visible from its first sample');
  assert(transitions[1][0].height>0&&transitions[1][0].height<1);assert.equal(transitions[2][0].height,1,'rise finishes within 450ms');
  assert.equal(transitions[3][0].alpha,.4,'the first missing sample dims the box at once');assert(transitions[4][0].alpha>0&&transitions[4][0].alpha<1);assert.deepEqual(transitions[5],[],'disappeared box is removed after 600ms fade without a hold');
  const earlyFade=await page.evaluate(()=>ccncBoxTransitions(data.frames,19,.95)[0].alpha);assert(earlyFade<1&&earlyFade>0,'fade begins immediately without a hold');
  assert.deepEqual(await page.evaluate(()=>ccncBoxTransitions(data.frames,31,1.55)),[],'600ms exit has finished');
  await page.evaluate(()=>setTime(.1));const entering=await overlayImage();await page.evaluate(()=>setTime(.85));const grown=await overlayImage();assert.notEqual(entering,grown,'box visibly rises');
  const maxAlpha=()=>page.locator('#videoOverlay').evaluate(c=>{const pixels=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let max=0;for(let i=3;i<pixels.length;i+=4)max=Math.max(max,pixels[i]);return max});
  const opaqueEdges=await maxAlpha();await page.evaluate(()=>setTime(1.25));assert((await maxAlpha())<opaqueEdges,'faces and edges fade together');
  const pausedBox=await overlayImage();await page.waitForTimeout(180);assert.equal(await overlayImage(),pausedBox,'box animation freezes while paused');
  await page.evaluate(()=>setTime(1.9));assert(!(await pixels()),'exit removes all box pixels');
  await page.evaluate(()=>setTime(.1));assert.equal(await overlayImage(),entering,'backward seeking repeats the same growth');
  await page.evaluate(()=>{data.frames[20]=structuredClone(data.frames[12]);data.frames[20].t=1;setTime(1)});
  assert.equal(await page.evaluate(()=>ccncBoxTransitions(data.frames,idx,t).length),1,'reappearance replaces fading slot without duplicate');
  assert.equal(await page.evaluate(()=>ccncBoxTransitions(data.frames,idx,t)[0].height),1,'short dropout does not restart rising from the ground');
  const flicker=await page.evaluate(()=>{
   const frames=Array.from({length:60},(_,i)=>{const f=structuredClone(boxFixture);f.t=i*.05;if(i<2||i%3===0){f.ccncTargets=i%2?null:[];f.overlay.markers=[]}return f});
   const values=[20,21,22,23,24].map(i=>ccncBoxTransitions(frames,i,frames[i].t));
   const before=ccncBoxTransitions(frames,20,1);frames[20].valid=false;const gap=ccncBoxTransitions(frames,21,1.05);
   const fresh=Array.from({length:60},(_,i)=>{const f=structuredClone(boxFixture);f.t=i*.05;if(i>2&&i<40){f.ccncTargets=[];f.overlay.markers=[]}return f});
   return {values:values.map(row=>row.map(e=>[e.height,e.alpha])),gap,before:before.length,newHeight:ccncBoxTransitions(fresh,40,2)[0].height};
  });
  assert(flicker.values.every(row=>row.length===1&&row[0][0]===1),'short dropouts do not restart rising from the ground');
  assert.deepEqual(flicker.values.map(row=>row[0][1]>.99?'on':row[0][1]>.3&&row[0][1]<=.4?'dip':'?'),['on','dip','on','on','dip'],'each missing sample shows as a visible blink');
  assert.equal(flicker.before,1);assert.deepEqual(flicker.gap,[],'never fade across invalid log data');assert.equal(flicker.newHeight,0,'a detection after a completed exit grows anew');
  // Same car moving FF -> LF slides and recolors instead of fading out and popping in; positions glide between samples.
  const motion=await page.evaluate(()=>{
   const shift=(f,dx)=>f.overlay.markers[0].box=f.overlay.markers[0].box.map(p=>[p[0]+dx*p[2],p[1],p[2]]);
   const frames=Array.from({length:40},(_,i)=>{const f=structuredClone(boxFixture);f.t=i*.05;const t=f.ccncTargets[0];
    if(i>=20){t.slot='LF';t.yRel=(t.yRel??0)+1;shift(f,-.2)}return f});
   const at=(i,time)=>ccncBoxTransitions(frames,i,time);
   const start=at(20,1),mid=at(22,1.1),done=at(28,1.4);
   const xOf=e=>e.marker.box[0][0]/e.marker.box[0][2],x0=xOf(at(19,.95)[0]),x1=xOf(done[0]);
   const glide=Array.from({length:30},(_,i)=>{const f=structuredClone(boxFixture);f.t=i*.05;shift(f,i*.01);return f});
   const g=ccncBoxTransitions(glide,10,.525)[0],gx=xOf(g),gA=glide[10].overlay.markers[0].box[0],gB=glide[11].overlay.markers[0].box[0];
   const far=frames.map(f=>structuredClone(f));for(let i=20;i<40;i++){far[i].ccncTargets[0].x+=10}
   const farStart=ccncBoxTransitions(far,20,1);
   document.getElementById('ccncMotion').checked=false;
   const off={handoff:at(20,1),fade:at(21,1.05),glide:xOf(ccncBoxTransitions(glide,10,.525)[0])};
   document.getElementById('ccncMotion').checked=true;
   return {start:start.map(e=>[e.target.slot,e.height,e.color]),mid:mid.map(e=>[e.target.slot,xOf(e),e.color]),x0,x1,done:done.map(e=>[e.target.slot,e.color]),
    gx,ga:gA[0]/gA[2],gb:gB[0]/gB[2],glideAnimated:g.animated,farStart:farStart.map(e=>[e.target.slot,e.height]),off:{handoff:off.handoff.map(e=>[e.target.slot,e.height]),fade:off.fade.filter(e=>e.target.slot==='FF').length,glide:off.glide}};
  });
  assert.deepEqual(motion.start.map(e=>e[0]),['LF'],'old FF slot does not fade out while the same car moves to LF');
  assert.equal(motion.start[0][1],1,'a handed-off car does not rise like a new detection');assert.equal(motion.start[0][2],'#8deeff','handoff starts in the previous slot color');
  assert(motion.mid[0][1]<motion.x0&&motion.mid[0][1]>motion.x1,'box slides between the two slot positions');
  assert(!['#8deeff','#4aaaff'].includes(motion.mid[0][2]),'color crossfades during the slide');assert.deepEqual(motion.done,[['LF','#4aaaff']]);
  assert(motion.gx>motion.ga&&motion.gx<motion.gb&&motion.glideAnimated,'box position is interpolated between 20 Hz samples');
  assert(motion.farStart.some(e=>e[0]==='LF'&&e[1]===0)&&motion.farStart.some(e=>e[0]==='FF'),'a distant new car is a new detection, not a handoff');
  assert.deepEqual(motion.off,{handoff:[['LF',1]],fade:0,glide:motion.ga},'turning off smooth motion shows recorded samples as-is');
  // Real hand-overs are not always back to back: the cluster may skip samples, send both slots for a moment,
  // or move the car by up to a lane sideways. None of these may look like a new car rising.
  const handovers=await page.evaluate(()=>{
   const make=(ff,lf,dy=1)=>Array.from({length:40},(_,i)=>{const f=structuredClone(boxFixture);f.t=i*.05;const base=f.ccncTargets[0],box=f.overlay.markers[0].box;
    f.ccncTargets=[];f.overlay.markers=[];
    if(ff(i)){f.ccncTargets.push({...base});f.overlay.markers.push({kind:'ccnc',index:f.ccncTargets.length-1,box})}
    if(lf(i)){f.ccncTargets.push({...base,slot:'LF',yRel:(base.yRel??0)+dy});f.overlay.markers.push({kind:'ccnc',index:f.ccncTargets.length-1,box:box.map(p=>[p[0]-.2*p[2],p[1],p[2]])})}
    return f});
   const view=(frames,i)=>ccncBoxTransitions(frames,i,frames[i].t).map(e=>[e.target.slot,e.height]);
   const gap=make(i=>i<20,i=>i>=23),overlap=make(i=>i<23,i=>i>=20),wide=make(i=>i<20,i=>i>=20,3.4),twoCars=make(i=>true,i=>i>=20);
   // FF's car moves to LF while FF picks up the next car further ahead.
   const next=make(i=>true,i=>i>=20);for(let i=20;i<40;i++){next[i].ccncTargets[0].x+=25;next[i].overlay.markers[0].box=next[i].overlay.markers[0].box.map(p=>[p[0],p[1]-.1*p[2],p[2]])}
   const nextView=[20,21,30].map(i=>ccncBoxTransitions(next,i,next[i].t).map(e=>[e.target.slot,e.height,e.color]));
   const glide=ccncBoxTransitions(next,19,.975).map(e=>e.target.slot);
   return {gap:[21,23,24,30].map(i=>view(gap,i)),overlap:[20,21,22,24].map(i=>view(overlap,i)),wide:[20,21].map(i=>view(wide,i)),twoCars:view(twoCars,20),nextView,glide};
  });
  assert.deepEqual(handovers.gap,[[['FF',1]],[['LF',1]],[['LF',1]],[['LF',1]]],'skipped samples: FF dims, then LF takes over without rising and FF stops fading');
  assert.deepEqual(handovers.overlap,[[['LF',1]],[['LF',1]],[['LF',1]],[['LF',1]]],'both slots sent briefly: one box, no rise');
  assert.deepEqual(handovers.wide,[[['LF',1]],[['LF',1]]],'a lane-wide sideways move is still the same car');
  assert.deepEqual(handovers.nextView[0].map(e=>e.slice(0,2)),[['LF',1],['FF',0]],'the car that was FF slides to LF; the next car in FF rises');
  assert.equal(handovers.nextView[0][0][2],'#8deeff','LF starts in the FF color it came from');
  assert.deepEqual(handovers.nextView[2].map(e=>e.slice(0,2)),[['LF',1],['FF',1]]);
  assert.deepEqual(handovers.glide,['FF'],'no glide from one car to another within a slot');
  assert.deepEqual(handovers.twoCars,[['LF',0],['FF',1]],'a second car next to a staying FF rises as a new detection');
  const savedMotion=await page.evaluate(()=>{const e=document.getElementById('ccncMotion');e.click();const saved=JSON.parse(localStorage.getItem('roadviewer-display-preferences')).checks.ccncMotion;e.click();return saved});
  assert.equal(savedMotion,false,'smooth motion setting is saved with the display preferences');
  await page.emulateMedia({reducedMotion:'reduce'});await page.evaluate(()=>setTime(.1));assert.equal(await overlayImage(),grown,'reduced motion shows full box immediately');
  await page.evaluate(()=>setTime(.9));assert(!(await pixels()),'reduced motion hides removed box immediately');
  // Synthetic level road and an unchanged radar position: only the recorded CCNC class changes.
  await setBoxHeight(130);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(()=>{
   data.frames=Array.from({length:40},(_,i)=>{
    const f=structuredClone(boxFixture);f.t=i*.05;f.ccncTargets=[{slot:'FF',detect:i<10?4:i<13?5:6,x:3.5,y:0}];
    f.overlay=buildReplayOverlay(f,{basis:[[.5,.46,1],[.68,0,0],[0,.8,0]],height:1.3,lanes:[],edges:[],position:[]});
    return f;
   });
  });
  const truckStyle=()=>page.evaluate(()=>{const {truck,length,width,heightScale,color,boxColor}=ccncBoxTransitions(data.frames,idx,t)[0];return {truck,length,width,heightScale,color,boxColor}});
  const saveTruckImage=async name=>{
   if(process.env.RV_TEST_TRUCK_PNG_DIR)await page.locator('#videoOverlay').screenshot({path:process.env.RV_TEST_TRUCK_PNG_DIR+'/'+name+'.png'});
  };
  await page.evaluate(()=>setTime(.2));
  const car=await truckStyle();assert.deepEqual(car,{truck:0,length:4.5,width:1.8,heightScale:1,color:'#8deeff',boxColor:'#8deeff'});
  await saveTruckImage('01-car');
  await page.evaluate(()=>setTime(.65));
  const halfway=await truckStyle();assert(Math.abs(halfway.truck-.5)<1e-8&&Math.abs(halfway.length-6.25)<1e-8&&Math.abs(halfway.width-2.05)<1e-8&&Math.abs(halfway.heightScale-1.5)<1e-8);
  assert.equal(halfway.color,car.color,'the ground arc and label keep the slot colour');assert([1,3,5].every(i=>Math.abs(parseInt(halfway.boxColor.slice(i,i+2),16)-parseInt('#c6cc92'.slice(i,i+2),16))<=1),'the box eases halfway to amber');const middleImage=await overlayImage();
  await saveTruckImage('02-morph');
  await page.evaluate(()=>setTime(.85));
  const truck=await truckStyle();assert.deepEqual(truck,{truck:1,length:8,width:2.3,heightScale:2,color:'#8deeff',boxColor:'#ffaa24'});
  const fullTruck=await overlayImage();assert.notEqual(middleImage,fullTruck);
  await saveTruckImage('03-truck');
  const [handoff,replacement]=await page.evaluate(()=>{
   const frames=structuredClone(data.frames);
   for(let i=13;i<frames.length;i++){
    const target=frames[i].ccncTargets[0];
    target.slot='LF';target.y=-2;target.detect=4;
   }
   const handoff=ccncBoxTransitions(frames,13,.65)[0].truck;
   for(let i=13;i<frames.length;i++)Object.assign(frames[i].ccncTargets[0],{slot:'FF',x:20,y:0});
   return [handoff,ccncBoxTransitions(frames,13,.65)[0].truck];
  });
  assert(Math.abs(handoff-.5)<1e-8,'a handoff keeps the morph already in progress');
  assert.equal(replacement,0,'the replacement car does not inherit the previous truck shape');
  await page.evaluate(()=>setTime(.65));assert.equal(await overlayImage(),middleImage,'seeking replays the same class morph');
  await settingAction('#ccncMotion','uncheck');assert.equal(await overlayImage(),fullTruck,'motion setting settles the truck immediately');
  await settingAction('#ccncMotion','check');
  await page.emulateMedia({reducedMotion:'reduce'});await page.evaluate(()=>setTime(.65));
  assert.equal(await overlayImage(),fullTruck,'reduced motion settles the truck immediately');
  const verticalLights=()=>page.evaluate(()=>{
   const c=document.getElementById('videoOverlay'),ctx=c.getContext('2d'),video=document.getElementById('video');
   const paths=[],original=ctx.createLinearGradient;let images=0;const drawImage=ctx.drawImage;
   ctx.createLinearGradient=function(x,y,toX,toY){
    if(x>0&&Math.abs(x-toX)<1e-6&&y>toY)paths.push({x,y,toY});
    return original.call(this,x,y,toX,toY);
   };
   ctx.drawImage=function(...args){images++;return drawImage.apply(this,args)};
   try{render()}finally{ctx.createLinearGradient=original;ctx.drawImage=drawImage}
   const w=c.clientWidth,h=c.clientHeight,ratio=Math.min(w/video.videoWidth,h/video.videoHeight),vw=ratio*video.videoWidth,vh=ratio*video.videoHeight;
   const at=(x,y)=>ctx.getImageData(Math.round(x*c.width/w),Math.round(y*c.height/h),1,1).data[3];
   const rear=paths.filter(p=>p.y===Math.max(...paths.map(p=>p.y))).sort((a,b)=>a.x-b.x);
   return {paths,images,vw,vh,roof:rear.length===2?at((rear[0].x+rear[1].x)/2,rear[0].toY):null};
  });
  const rearDepth=3.5+1.52;
  // Rear height (m), length (m) and width (m) of the drawn box, read back from its uprights in the projection.
  const boxSize=shape=>{
   const spans=shape.paths.map(p=>p.y-p.toY).sort((a,b)=>b-a),rear=shape.paths.filter(p=>Math.abs(p.y-p.toY-spans[0])<1e-6).sort((a,b)=>a.x-b.x);
   return {height:spans[0]*rearDepth/(.8*shape.vh),length:rearDepth*(spans[0]/spans[3]-1),width:(rear[1].x-rear[0].x)*rearDepth/(.68*shape.vw),centre:(rear[0].x+rear[1].x)/2};
  };
  const shape=await verticalLights(),size=boxSize(shape);
  assert.equal(shape.paths.length,4,'truck has four box uprights');
  assert.equal(shape.images,0,'no light beams are drawn for a truck');
  assert(Math.abs(size.height-2.6)<1e-6,'truck height is twice the 1.3 m setting');
  assert(Math.abs(size.length-8)<1e-6,'front edge is exactly 8 m forward in the projection');
  assert(Math.abs(size.width-2.3)<1e-6&&Math.abs(size.centre-195)<1e-6,'2.3 m width is centred on the same rear anchor');
  assert.equal(shape.roof,0,'truck has a transparent roof line');
  // Person, bicycle and motorcycle get their own box size the same way, on the same rear anchor.
  for(const [detect,length,width,height,tint] of [[7,.6,.6,1.3*1.35,'#ff9ac6'],[10,1.8,.6,1.3*1.35,'#b6e86a'],[11,2.2,.8,1.3*1.15,'#b6e86a']]){
   await page.evaluate(detect=>{data.frames.forEach(f=>{f.ccncTargets[0].detect=detect});setTime(.85)},detect);
   const style=await truckStyle();assert.equal(style.truck,0);assert.equal(style.color,'#8deeff',`class ${detect} arc keeps the slot colour`);assert.equal(style.boxColor,tint,`class ${detect} box colour`);
   const other=boxSize(await verticalLights());
   assert(Math.abs(other.length-length)<1e-6&&Math.abs(other.width-width)<1e-6&&Math.abs(other.height-height)<1e-6&&Math.abs(other.centre-195)<1e-6,`class ${detect} box is ${length} x ${width} x ${height} m`);
  }
  await page.evaluate(()=>{data.frames.forEach((f,i)=>{f.ccncTargets[0].detect=i<10?4:i<13?5:6});setTime(.85)});
  await settingAction('#vehicleBoxes','uncheck');assert(await pixels(),'the ground arc stays with boxes hidden');
  const withoutBox=await verticalLights();
  assert.deepEqual(withoutBox.paths,[],'no box uprights remain');
  await settingAction('#ccncTargets','uncheck');assert(!(await pixels()),'hiding CCNC removes the truck mark');
  await settingAction('#ccncTargets','check');await settingAction('#vehicleBoxes','check');
  await page.evaluate(()=>{data.frames=[boxFixture];setTime(0)});
  await setBoxHeight(200);
  await settingAction('#ccncTargets','uncheck');assert(!(await pixels()));
  await settingAction('#ccncTargets','check');
  await settingAction('#overlayHeight','click');
  await page.evaluate(()=>{data.frames[0].overlay=null;render()});
  assert((await page.locator('#overlayStatus').textContent()).includes('보정'));
  await page.locator('#modelPathWidth').evaluate(e=>{e.value=200;e.dispatchEvent(new Event('input'));e.dispatchEvent(new Event('change'))});
  await settingAction('#boxLabels','uncheck');
  await settingAction('#bsdWalls','uncheck');await page.locator('#bsdHeight').evaluate(e=>{e.value=240;e.dispatchEvent(new Event('input'));e.dispatchEvent(new Event('change'))});
  await page.evaluate(()=>{document.querySelector('#leadMark [data-mark=line]').click();document.getElementById('gapTarget').click()});
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('roadviewer-display-preferences')).leadMark),'line','앞차거리 choice saved with the display preferences');
  await page.reload();await page.waitForFunction(()=>!document.getElementById('play').disabled);
  assert(!(await page.locator('#bsdWalls').isChecked()));assert.equal(await page.locator('#bsdHeight').inputValue(),'240');
  await settingAction('#bsdWalls','check');await page.locator('#bsdHeight').evaluate(e=>{e.value=120;e.dispatchEvent(new Event('input'))});

  assert(!(await page.locator('#boxLabels').isChecked()),'box label preference survives reload');await settingAction('#boxLabels','check');
  assert.deepEqual(await page.evaluate(()=>[[...document.querySelectorAll('#leadMark button')].map(b=>b.getAttribute('aria-pressed')),document.getElementById('gapTarget').checked,document.getElementById('vehicleBoxes').checked,document.getElementById('ccncOpacity').disabled]),[['false','true','false'],false,true,false],'앞차거리, 목표 차간 거리 and 차량 박스 survive reload');
  await page.evaluate(()=>{document.querySelector('#leadMark [data-mark=arc]').click();document.getElementById('gapTarget').click()});
  assert.equal(await page.locator('#modelPathWidth').inputValue(),'200','path width survives reload');
  assert.equal(await page.locator('#ccncBoxHeight').inputValue(),'200','box height survives reload');
  assert.equal(await page.locator('#ccncOpacity').inputValue(),'45','box opacity survives reload');
  assert.equal(await page.locator('#ccncTargets').isChecked(),true,'CCNC preference survives reload');
  assert.equal(await page.locator('#videoOverlayToggle').getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#overlayHeight').getAttribute('aria-pressed'),'false');
  assert.equal(await page.locator('#overlayHeightRange').inputValue(),'75','height setting survives reload independently of toggle');
  await page.waitForFunction(()=>document.getElementById('video').videoWidth>0);
  const laneStyles=await page.evaluate(()=>{
   const result=[],original=CanvasRenderingContext2D.prototype.stroke;
   CanvasRenderingContext2D.prototype.stroke=function(){if(this.strokeStyle==='#57d9b0')result.push({canvas:this.canvas.id,width:this.lineWidth,alpha:this.globalAlpha,glow:this.shadowBlur,dash:this.getLineDash()});return original.call(this)};
   const f=data.frames[0];f.lanes=[[[10,-1],[30,-1]],[[10,1],[30,1]]];f.lp=[.2,.8];f.overlay.lanes=[[[.3,.8],[.4,.5]],[[.7,.8],[.6,.5]]];f.overlay.laneBands=[[[[.29,.8],[.398,.5]],[[.31,.8],[.402,.5]]],[[[.69,.8],[.598,.5]],[[.71,.8],[.602,.5]]]];
   try{render()}finally{CanvasRenderingContext2D.prototype.stroke=original}
   f.lanes=[];f.lp=[];f.overlay.lanes=[];render();return result;
  });
  const roadLines=laneStyles.filter(s=>s.canvas==='road');assert.equal(roadLines.length,2);
  assert(roadLines.every(s=>s.glow===0),'plan-view lanes do not glow');
  for(const [i,p] of [.2,.8].entries()){assert(Math.abs(roadLines[i].width-(.6+.8*p))<1e-6);assert(Math.abs(roadLines[i].alpha-p*.65)<1e-6);assert.deepEqual(roadLines[i].dash,p<.5?[6,5]:[])}
  const videoLanes=await page.evaluate(()=>{
   const f=data.frames[0],modes=[],original=CanvasRenderingContext2D.prototype.fill;CanvasRenderingContext2D.prototype.fill=function(...args){if(this.canvas.id==='videoOverlay')modes.push([this.globalCompositeOperation,this.shadowBlur]);return original.apply(this,args)};
   f.lanes=[[[10,-1],[30,-1]],[[10,1],[30,1]]];f.lp=[.2,.8];f.overlay.lanes=[[[.3,.8],[.4,.5]],[[.7,.8],[.6,.5]]];f.overlay.laneBands=[[[[.29,.8],[.398,.5]],[[.31,.8],[.402,.5]]],[[[.69,.8],[.598,.5]],[[.71,.8],[.602,.5]]]];
   try{render()}finally{CanvasRenderingContext2D.prototype.fill=original}
   const c=document.getElementById('videoOverlay'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data,sum=[0,0];
   for(let i=0;i<d.length;i+=4)sum[(i/4)%c.width<c.width/2?0:1]+=d[i+3];
   f.lanes=[];f.lp=[];f.overlay.lanes=[];render();return {modes,sum};
  });
  assert(videoLanes.modes.length&&videoLanes.modes.every(([mode,blur])=>mode==='lighter'&&blur===0),'video lanes are additive light without shadow blur');
  assert(videoLanes.sum[0]>0&&videoLanes.sum[0]<videoLanes.sum[1],'video confidence still controls how bright the line is');
  assert.equal(await page.evaluate(()=>getComputedStyle(document.getElementById('videoOverlay')).mixBlendMode),'screen','the overlay only brightens the video');

  const shared=await page.evaluate(()=>({full:laneAppearance(1),threshold:laneAppearance(.75),upper:laneAppearance(.875),edge:laneAppearance(1,false),zero:laneAppearance(0),half:laneAppearance(.5),left:highlightBands({highlight:0,left:1,right:0}),both:highlightBands({highlight:3,left:0,right:1}),ribbon:ribbonEdges([[0,0],[10,0]],1.8)}));
  assert.deepEqual(shared.full,{width:11.25,alpha:.2,edge:1});assert.equal(shared.threshold.width,shared.full.width);assert(Math.abs(shared.threshold.alpha-.075)<1e-9);assert.equal(shared.upper.width,shared.full.width);assert(Math.abs(shared.upper.alpha-.1375)<1e-9);assert.deepEqual(shared.edge,{width:15,alpha:.1,edge:1});assert.equal(shared.zero.width,0);assert.equal(shared.half.width,7.5);assert.equal(shared.half.alpha,.05);
  assert.deepEqual(shared.left,['#62ed9e',null,null]);assert.deepEqual(shared.both,[null,'#55b9ff','#62ed9e']);
  assert.deepEqual(shared.ribbon,[[[0,.9],[10,.9]],[[0,-.9],[10,-.9]]]);
  await page.evaluate(()=>{const f=data.frames[0];f.overlay.path=[];f.overlay.targetLine=[[.3,.7],[.7,.7]];f.ccncRoad={target:1,distance:25,highlight:0,left:0,right:0};render()});
  assert(await pixels(),'target distance line draws');
  await page.evaluate(()=>{data.frames[0].ccncRoad.distance=100;render()});assert(await pixels(),'camera TARGET beyond the road range remains visible');
  await page.evaluate(()=>{data.frames[0].ccncRoad.distance=25;render()});

  await page.evaluate(()=>{data.frames[0].lanes=[[],[[0,-2],[50,-2]],[[0,2],[50,2]]];render()});
  const targetLabels=()=>renderedLabels().then(rows=>rows.filter(row=>row.text.startsWith('TARGET')));
  assert.equal((await targetLabels()).length,2,'TARGET labels appear in camera and road views');
  await settingAction('#targetLabels','uncheck');assert.deepEqual(await targetLabels(),[],'TARGET toggle hides both labels');assert(await pixels(),'TARGET line remains visible');
  assert(await page.locator('#boxLabels').isChecked());assert(await page.locator('#bsdLabels').isChecked());
  await settingAction('#targetLabels','check');assert.equal((await targetLabels()).length,2);

  const targetStats=()=>page.evaluate(()=>{let fills=0;const original=CanvasRenderingContext2D.prototype.fill;CanvasRenderingContext2D.prototype.fill=function(...args){if(this.canvas.id==='videoOverlay')fills++;return original.apply(this,args)};try{render()}finally{CanvasRenderingContext2D.prototype.fill=original}return fills});
  const brakeTest=await page.evaluate(()=>{
   const make=(a,t=0)=>({valid:true,t,roadSignals:{acceleration:a}});
   const c=document.createElement('canvas');c.width=120;c.height=20;const ctx=c.getContext('2d');paintTargetLine(ctx,[10,10],[110,10],'#7be5ff');
   const alpha=x=>ctx.getImageData(x,10,1,1).data[3];
   return {levels:[null,1,0,-1.5,-3,-6].map(a=>targetBrakeLevel([make(a)],0)),smooth:targetBrakeLevel([make(0),make(-3,.05)],1),gap:targetBrakeLevel([make(-3),make(null,.05)],1),alpha:[alpha(10),alpha(30),alpha(60),alpha(109)]};
  });
  assert.deepEqual(brakeTest.levels,[0,0,0,.5,1,1]);assert(brakeTest.smooth>0&&brakeTest.smooth<1);assert.equal(brakeTest.gap,0);
  assert(brakeTest.alpha[0]<brakeTest.alpha[1]&&brakeTest.alpha[1]<brakeTest.alpha[2]&&brakeTest.alpha[3]<brakeTest.alpha[1],'distance line fades at both ends');
  await page.evaluate(()=>{const f=data.frames[0];f.overlay.targetSections=Array.from({length:17},(_,i)=>[[.5,.7+i*.012,1],[.2+i*.008,0,0]]);f.roadSignals={acceleration:0}});
  const targetWidths=await page.evaluate(()=>[1,1.8,3].map(width=>{const p=targetSectionPoints([[.5,.7,1],[.2,0,0]],width);return p[1][0]-p[0][0]}));
  for(let i=0;i<3;i++)assert(Math.abs(targetWidths[i]-[.2,.36,.6][i])<1e-9,'target width uses car width');
  const levelTarget=await page.evaluate(()=>({projected:targetSectionPoints([[.5,.7,1],[.2,.12,.08]],1.8),legacy:horizontalTargetLine([[.3,.6],[.7,.8]]),invalid:horizontalTargetLine([null,[1,2]])}));
  assert.equal(levelTarget.projected[0][1],levelTarget.projected[1][1],'camera roll/depth cannot tilt TARGET');assert.deepEqual(levelTarget.legacy,[[.3,.7],[.7,.7]]);assert.equal(levelTarget.invalid,null);
  {const mark=async m=>{await page.evaluate(m=>{document.querySelector('#leadMark [data-mark='+m+']').click();render()},m);return page.evaluate(()=>{const c=document.getElementById('videoOverlay'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<d.length;i+=4)if(d[i])n++;return n})};
   const labelsOf=()=>renderedLabels().then(rows=>rows.filter(row=>row.canvas==='videoOverlay'&&row.text.startsWith('TARGET')));
   const arc=await mark('arc'),line=await mark('line');assert(arc>0&&line>0&&arc!==line,'호 and 선 both draw, differently');
   assert.equal((await labelsOf()).length,1);
   await page.evaluate(()=>{data.frames[0].roadSignals.acceleration=-3});const off=await mark('off');assert.equal(off,0,'끄기 draws neither the mark nor the deceleration glow');assert.deepEqual(await labelsOf(),[],'nor its text');
   await page.evaluate(()=>{data.frames[0].roadSignals.acceleration=0});
   assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('#leadMark button')].map(b=>b.getAttribute('aria-pressed'))),['true','false','false']);await mark('arc');
   // Target following distance: amber marks at the path edges whenever longitudinal control is on (lead or not); red lead when closer than 85 %.
   const amber=()=>page.evaluate(()=>{const c=document.getElementById('videoOverlay'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0,red=0;for(let i=0;i<d.length;i+=4){if(d[i+3]>40&&d[i]>200&&d[i+1]>150&&d[i+2]<d[i+1]-40)n++;if(d[i+3]>40&&d[i]>200&&d[i+1]<150&&d[i+2]<150)red++}return {n,red}});
   const color=()=>renderedLabels().then(rows=>rows.find(row=>row.canvas==='videoOverlay'&&row.text.startsWith('TARGET'))?.color);
   await page.evaluate(()=>{const f=data.frames[0];f.overlay.pathX=[0,10,20,30,40];f.overlay.pathProjection=f.overlay.pathX.map(x=>[.5,.7+.3*10/(x+10),1]);f.overlay.pathSides=f.overlay.pathX.map(x=>[.06*10/(x+10),0,0]);f.gapTarget=15;render()});
   const shown=await amber();assert(shown.n>0,'amber target marks drawn');assert.equal(shown.red,0);assert.equal(await color(),'#7be5ff');
   await page.evaluate(()=>document.getElementById('gapTarget').click());assert.equal((await amber()).n,0,'목표 차간 거리 switch hides them');await page.evaluate(()=>document.getElementById('gapTarget').click());
   await page.evaluate(()=>{data.frames[0].gapTarget=null;render()});assert.equal((await amber()).n,0,'no value (older logs): no marks');
   await page.evaluate(()=>{data.frames[0].gapTarget=30;render()});const close=await amber();assert(close.n>0,'too close: amber marks still drawn');assert(close.red>0,'too close: the lead mark turns red');assert.equal(await color(),'#ff5f5f','and its text');
   await mark('off');{const r=await amber();assert(r.n>0&&r.red===0,'lead mark off: target marks stay')}await mark('arc');
   await page.evaluate(()=>{const f=data.frames[0];f.gapTarget=15;f.__road=f.ccncRoad;f.ccncRoad={...f.ccncRoad,target:0,distance:0};render()});assert((await amber()).n>0,'no lead: target marks drawn');
   {const withControl=state=>page.evaluate(state=>{window.rvControlState=()=>state;render()},state),now=await page.evaluate(()=>document.getElementById('video').currentTime);
    await page.evaluate(()=>{window.__control=window.rvControlState});
    await withControl({on:false,at:null});assert.equal((await amber()).n,0,'longitudinal control off: no target marks');
    await withControl({on:true,at:null});const full=(await amber()).n;assert(full>0,'control on: drawn');
    await withControl({on:true,at:now-.03});const easing=(await amber()).n;assert(easing<full,`just switched on: fading in (${easing} < ${full})`);
    await page.evaluate(()=>{window.rvControlState=window.__control;const f=data.frames[0];f.ccncRoad=f.__road;delete f.__road;render()})}
   await page.evaluate(()=>{const f=data.frames[0];f.gapTarget=null;delete f.overlay.pathX;delete f.overlay.pathProjection;delete f.overlay.pathSides;render()});}
  const noBrake=await targetStats();
  await page.evaluate(()=>{data.frames[0].roadSignals.acceleration=-1.5});const lightBrake=await targetStats();
  await page.evaluate(()=>{data.frames[0].roadSignals.acceleration=-3});const heavyBrake=await targetStats();
  assert(heavyBrake>lightBrake&&lightBrake>noBrake,'stronger deceleration extends the trail');
  await page.evaluate(()=>{data.frames[0].roadSignals.acceleration=null});assert.equal(await targetStats(),noBrake,'missing acceleration never invents braking');
  await page.evaluate(()=>{data.frames[0].roadSignals=null;data.frames[0].ccncRoad.target=0;render()});assert(!(await pixels()),'hidden TARGET does not draw a distance line');
  await page.evaluate(()=>{data.frames[0].ccncRoad.blinkerLeft=true;render()});assert(await pixels(),'blinker renders');
  {
   const blinkerHeight=()=>page.locator('#videoOverlay').evaluate(c=>{
    const rgba=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
    let top=c.height,bottom=-1;
    for(let y=0;y<c.height;y++)for(let i=4*y*c.width+3;i<4*(y+1)*c.width;i+=4){
     if(rgba[i]>64){top=Math.min(top,y);bottom=y;break}
    }
    return Math.max(0,bottom-top+1)/devicePixelRatio;
   });
   const originalViewport=page.viewportSize(),phoneHeight=await blinkerHeight();
   // The media-query listeners use the saved width when they switch to the desktop profile.
   await page.evaluate(()=>localStorage.setItem('roadviewer-layout-width','1920'));
   await page.setViewportSize({width:1920,height:1400});
   await page.evaluate(()=>{setReplayLayout('stack');syncLayoutWidth()});
   await page.waitForFunction(()=>{
    const v=document.getElementById('video'),c=document.getElementById('videoOverlay');
    const videoWidth=Math.min(c.clientWidth,c.clientHeight*v.videoWidth/v.videoHeight);
    return videoWidth>=1800&&c.width===Math.round(c.clientWidth*devicePixelRatio)&&c.height===Math.round(c.clientHeight*devicePixelRatio);
   });
   const desktopHeight=await blinkerHeight();
   assert(phoneHeight>0&&desktopHeight>=phoneHeight*1.8,`blinker grows with the video (${phoneHeight}px → ${desktopHeight}px)`);
   await page.setViewportSize(originalViewport);
   await page.evaluate(()=>{localStorage.removeItem('roadviewer-layout-width');setReplayLayout('auto');syncLayoutWidth()});
  }
  assert.deepEqual(await page.evaluate(()=>limitRoadPoints([[0,1],[30,2],[60,3]],40)),[[0,1],[30,2],[40,2+1/3]],'plan view clips BSD at the interpolated 40m boundary');
  const labelState=await page.evaluate(()=>{
   const c=document.createElement('canvas');c.width=300;c.height=100;const x=c.getContext('2d');x.globalAlpha=.25;x.shadowBlur=9;
   let textAlpha;const fill=x.fillText.bind(x);x.fillText=(...args)=>{textAlpha=x.globalAlpha;fill(...args)};
   hudLabel(x,'TARGET · 25.0 m',150,50,'#7be5ff');return {textAlpha,alpha:x.globalAlpha,blur:x.shadowBlur};
  });assert.deepEqual(labelState,{textAlpha:.25,alpha:.25,blur:9},'HUD labels preserve fade and canvas state');
  const wallGrid=await page.evaluate(()=>{
   const strokes=[],vertical=[];let pathStrokes=0,fills=0;const c=document.createElement('canvas'),x=c.getContext('2d'),stroke=x.stroke.bind(x),fill=x.fill.bind(x);
   x.fill=(...args)=>{fills++;fill(...args)};
   x.stroke=(...args)=>{if(args.length)pathStrokes++;else vertical.push(x.shadowBlur);if(x.strokeStyle==='#ffd367')strokes.push(1);stroke(...args)};
   paintBlindspotWall(x,[[10,90],[190,50]],[[10,10],[190,0]],1,0,true);const camera=strokes.length,cameraBeams=pathStrokes,cameraFills=fills;
   paintBlindspotWall(x,[[10,90],[190,50]],[[10,10],[190,0]],1,0,false);return {camera,cameraBeams,cameraFills,vertical,plan:strokes.length};
  });assert.deepEqual(wallGrid,{camera:0,cameraBeams:4,cameraFills:1,vertical:Array.from({length:64},(_,i)=>i%8===0?[5,2]:[i%2===0?2:0]).flat(),plan:1},'dense fine moving filaments share one seamless surface, with a soft base glow and no wide streak fills');
  const edgePixels=await page.evaluate(()=>{
   const c=document.createElement('canvas');c.width=300;c.height=200;const x=c.getContext('2d');
   const alpha=(px,py)=>x.getImageData(px,py,1,1).data[3];
   paintBlindspotEdge(x,300,200,1,1,0);
   const right=[alpha(299,100),alpha(285,100),alpha(150,100),alpha(0,100),alpha(299,22)];
   x.clearRect(0,0,300,200);paintBlindspotEdge(x,300,200,1,0,0);
   return {right,left:alpha(0,100),opposite:alpha(299,100)};
  });assert(edgePixels.right[0]>edgePixels.right[1]&&edgePixels.right[1]>0);assert.equal(edgePixels.right[2],0);assert.equal(edgePixels.right[3],0);assert(edgePixels.right[4]<edgePixels.right[0]);assert(edgePixels.left>0);assert.equal(edgePixels.opposite,0);
  let wallTestTime=0;const wallImage=()=>page.evaluate(time=>{const c=document.createElement('canvas');c.width=200;c.height=100;paintBlindspotWall(c.getContext('2d'),[[10,90],[190,90]],[[10,10],[190,10]],1,time,true);return c.toDataURL()},wallTestTime||0);
  const stillWall=await wallImage();wallTestTime=.8;assert.equal(await wallImage(),stillWall,'reduced motion disables wall scan');
  await page.emulateMedia({reducedMotion:'no-preference'});wallTestTime=0;const scanningWall=await wallImage();wallTestTime=.8;assert.notEqual(await wallImage(),scanningWall,'wall scan follows replay time');await page.emulateMedia({reducedMotion:'reduce'});
  const streaks=await page.evaluate(()=>{
   const tracks=Array.from({length:10},(_,i)=>Array.from({length:301},(_,j)=>blindspotStreakPosition(i,j*.1)));
   return {bounded:tracks.flat().every(v=>v>0&&v<1),reverse:tracks.every(row=>row.some((v,i)=>i&&v>row[i-1])&&row.some((v,i)=>i&&v<row[i-1])),smooth:tracks.every(row=>row.every((v,i)=>!i||Math.abs(v-row[i-1])<.02)),repeat:blindspotStreakPosition(3,2.5)===blindspotStreakPosition(3,2.5)};
  });assert.deepEqual(streaks,{bounded:true,reverse:true,smooth:true,repeat:true},'vertical streaks move smoothly back and forth without wrap jumps');
  {const beyond=await page.evaluate(()=>({near:pathBeyondLead(20,94),none:pathBeyondLead(20,21.5),moved:pathBeyondLead(21,94)}));
   const n=beyond.near;
   assert(n.length>10&&n[0][0]>=21&&n.at(-1)[1]<=93.5&&n.every(([a,b])=>b-a<=3+1e-9)&&n.slice(0,-1).every(([a,b])=>Math.abs(b-a-3)<1e-9)&&n.every((d,i)=>!i||d[2]<=n[i-1][2])&&n.at(-1)[2]>=.12,'dashes past the lead to the path end, fading: '+JSON.stringify(n.slice(0,3)));
   assert.deepEqual(beyond.none,[],'no room past the lead: no dashes');
   assert.deepEqual(beyond.moved.map(d=>d[0]).slice(1,4),n.map(d=>d[0]).slice(1,4),'dashes stay on the road as the lead moves')}
  const chevrons=await page.evaluate(()=>{
   const c=document.createElement('canvas');c.width=400;c.height=100;const x=c.getContext('2d');let strokes=0;const stroke=x.stroke.bind(x);x.stroke=()=>{strokes++;stroke()};
   drawBlinkers(x,{blinkerLeft:true,blinkerRight:true},0,10,390,50);const rows=[];const pixels=x.getImageData(0,0,400,100).data;for(let y=0;y<100;y++)for(let px=0;px<400;px++)if(pixels[(y*400+px)*4+3]>5){rows.push(y);break}return {strokes,center:(Math.min(...rows)+Math.max(...rows))/2};
  });assert.equal(chevrons.strokes,6,'three chevrons per direction');assert(Math.abs(chevrons.center-50)<2,'AR arrows stay vertically centered');
  await page.emulateMedia({reducedMotion:'no-preference'});
  const easing=await page.evaluate(()=>{
   const frames=Array.from({length:41},(_,i)=>({t:i*.05,valid:true,roadSignals:{blindspotLeft:i>=4&&i<20,blindspotRight:i>=20}}));
   return [0,4,10,19,20,25,40].map(i=>blindspotLevels(frames,i,frames[i].t));
  });
  assert.deepEqual(easing[0],[0,0]);assert(easing[1][0]>0&&easing[1][0]<easing[2][0]);assert.equal(easing[3][0],1);
  assert(easing[4][0]<1&&easing[4][0]>easing[5][0]);assert.equal(easing[6][0],0);assert.equal(easing[6][1],1);
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.deepEqual(await page.evaluate(()=>blindspotLevels([{t:0,valid:true,roadSignals:{blindspotLeft:true}}],0,0)),[1,0]);
  await page.evaluate(()=>{const f=data.frames[0];f.ccncRoad.blinkerLeft=false;f.roadSignals={blindspotLeft:true};f.overlay.lanes=[[],[[.2,.9],[.4,.55]],[[.8,.9],[.6,.55]],[]];f.overlay.blindspotPaths=[[[1,4.5,5],[16,22,40]],[[4,4.5,5],[24,22,40]]];f.overlay.heightDirection=[0,-1,0];render()});
  assert(await pixels(),'blindspot renders without a CCNC command or radar detection');
  const wallEnds=await page.evaluate(()=>{
   // The left wall, sampled at 1 m and 40 m: where does its far end land for no car, an FF car only, and a TARGET?
   const f=data.frames[0],saved={x:f.overlay.blindspotX,road:f.ccncRoad,targets:f.ccncTargets},original=paintBlindspotWall,ends=[];let end=null;
   paintBlindspotWall=(ctx,bottom,...rest)=>{if(ctx.canvas.id==='videoOverlay'&&end===null)end=bottom.at(-1)?.[1]??null;return original(ctx,bottom,...rest)};
   try{
    f.overlay.blindspotX=[[1,40],[4,40]];
    for(const [road,targets] of [[{target:0,distance:0},[]],[{target:0,distance:0},[{slot:'FF',x:12,y:0}]],[{target:1,distance:12},[]]]){f.ccncRoad={...saved.road,...road};f.ccncTargets=targets;end=null;render();ends.push(end)}
   }finally{paintBlindspotWall=original;Object.assign(f.overlay,{blindspotX:saved.x});f.ccncRoad=saved.road;f.ccncTargets=saved.targets;render()}
   return ends;
  });
  assert(wallEnds.every(Number.isFinite),'wall drawn in every case');
  assert(wallEnds[1]>wallEnds[0]+1,'without a TARGET the FF car ends the wall short of the sampled lane');
  assert(Math.abs(wallEnds[1]-wallEnds[2])<.5,'an FF car and a TARGET at the same distance end the wall at the same place');
  const labelMotion=await page.evaluate(()=>{
   const f=data.frames[0],saved=f.overlay.blindspotPaths,original=hudLabel,positions=[];
   hudLabel=(ctx,text,x,y,...rest)=>{if(ctx.canvas.id==='videoOverlay'&&text==='좌측 사각지대 감지')positions.push([x,y]);return original(ctx,text,x,y,...rest)};
   try{
    // Adjacent samples cross the old nearest-vertex threshold during a small pan.
    for(const shift of [-.002,0,.002]){
     f.overlay.blindspotPaths=[[[.1+shift,.75+1.2,1],[.3+shift,.65+1.2,1]],[]];render();
    }
    // Both vertices are offscreen, but their connecting edge is visible.
    f.overlay.blindspotPaths=[[[-.2,.75+1.2,1],[1.2,.65+1.2,1]],[]];render();
    f.overlay.blindspotPaths=[[[-.2,.75+1.2,1],null,[1.2,.65+1.2,1]],[]];render();
   }finally{f.overlay.blindspotPaths=saved;hudLabel=original;render()}
   return positions;
  });
  assert.equal(labelMotion.length,4,'visible edges retain labels; missing geometry is not bridged');
  for(let i=1;i<3;i++){
   assert(Math.abs(labelMotion[i][0]-labelMotion[i-1][0])<.01,'label x stays anchored between samples');
   assert(Math.abs(labelMotion[i][1]-labelMotion[i-1][1])<2,'label y follows the edge without vertex jumps');
  }

  const wallDefault=await overlayImage();
  await settingAction('#bsdWalls','uncheck');assert(!(await pixels()),'BSD can be disabled independently');
  await settingAction('#ccncRoad','uncheck');await settingAction('#bsdWalls','check');assert(await pixels(),'BSD works even with CCNC road display disabled');
  await page.locator('#bsdHeight').evaluate(e=>{e.value=0;e.dispatchEvent(new Event('input'))});assert(!(await pixels()),'zero height hides video wall');
  await page.locator('#bsdHeight').evaluate(e=>{e.value=240;e.dispatchEvent(new Event('input'))});assert(await pixels());assert.notEqual(await overlayImage(),wallDefault,'BSD height changes projected wall');
  assert.equal(await page.evaluate(()=>localStorage.getItem('roadviewer-bsd-height')),'2.4');
  await page.locator('#bsdHeight').evaluate(e=>{e.value=120;e.dispatchEvent(new Event('input'))});await settingAction('#ccncRoad','check');

  assert((await renderedLabels()).some(v=>v.text==='좌측 사각지대 감지'),'BSD label appears when enabled');
  await settingAction('#boxLabels','uncheck');assert((await renderedLabels()).some(v=>v.text.includes('사각지대 감지')),'box toggle leaves BSD label visible');
  await settingAction('#bsdLabels','uncheck');
  assert(!(await renderedLabels()).some(v=>v.text.includes('사각지대 감지')),'BSD label hides');assert(await pixels(),'BSD wall remains visible');
  await settingAction('#boxLabels','check');

  assert(!(await renderedLabels()).some(v=>v.text.includes('사각지대 감지')),'box toggle cannot restore hidden BSD labels');await settingAction('#bsdLabels','check');
  const wallGlows=await page.evaluate(()=>{const found={road:[],videoOverlay:[]},original=CanvasRenderingContext2D.prototype.stroke;CanvasRenderingContext2D.prototype.stroke=function(...args){found[this.canvas.id]?.push(this.shadowBlur);return original.apply(this,args)};try{render()}finally{CanvasRenderingContext2D.prototype.stroke=original}return found});
  assert(wallGlows.road.every(v=>v===0),'all top-down strokes, including BSD and distance line, have no glow');assert(wallGlows.videoOverlay.some(v=>v>0),'video retains glow');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(()=>{window.bsdFixture=data.frames[0];data.frames=Array.from({length:41},(_,i)=>({...bsdFixture,t:i*.05}));setTime(0);toggle()});
  await page.waitForTimeout(250);const scanFirst=await page.locator('#videoOverlay').evaluate(c=>c.toDataURL());await page.waitForTimeout(250);
  assert.notEqual(await page.locator('#videoOverlay').evaluate(c=>c.toDataURL()),scanFirst,'held BSD geometry visibly animates during playback');
  await page.evaluate(()=>pause());const scanPaused=await page.locator('#videoOverlay').evaluate(c=>c.toDataURL());await page.waitForTimeout(150);assert.equal(await page.locator('#videoOverlay').evaluate(c=>c.toDataURL()),scanPaused,'BSD scan freezes when paused');
  await page.emulateMedia({reducedMotion:'reduce'});await page.evaluate(()=>{data.frames=[bsdFixture];setTime(0)});
  const wallBefore=await page.locator('#videoOverlay').evaluate(c=>c.toDataURL());
  await settingAction('#overlayHeight','click');
  assert.equal(await page.locator('#videoOverlay').evaluate(c=>c.toDataURL()),wallBefore,'marker height does not move wall');
  await page.evaluate(()=>{data.frames[0].roadSignals=null;data.frames[0].overlay.lanes=[];data.frames[0].ccncRoad.blinkerLeft=true;render()});

  await settingAction('#ccncRoad','uncheck');assert(!(await pixels()),'road toggle hides blinker');await settingAction('#ccncRoad','check');
  await page.evaluate(()=>{const f=data.frames[0];f.ccncRoad=null;f.overlay.path=[[.5,.6],[.5,.9]];render()});
  await page.evaluate(()=>{document.getElementById('modelPath').checked=true;render()});
  for(const viewport of [390,2200]){
   await page.setViewportSize({width:viewport,height:1000});
   for(const mode of ['auto','split','stack'])for(const width of [720,1920,920,1920]){
    await page.evaluate(({mode,width})=>{setReplayLayout(mode);const input=document.getElementById('layoutWidth');input.value=width;input.dispatchEvent(new Event('input'))},{mode,width});
    // The stacked phone video eases its height (and the overlay follows on resize): measure once it has settled.
    await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.target?.closest?.('.camera-panel')).map(a=>a.finished.catch(()=>{}))));
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const result=await page.evaluate(()=>{
     const v=document.getElementById('video'),c=document.getElementById('videoOverlay'),box=v.parentElement.getBoundingClientRect(),vr=v.getBoundingClientRect(),cr=c.getBoundingClientRect();
     const same=[vr,cr].every(r=>['x','y','width','height'].every(k=>Math.abs(r[k]-box[k])<1));
     const ratio=Math.min(vr.width/v.videoWidth,vr.height/v.videoHeight),vw=v.videoWidth*ratio,vh=v.videoHeight*ratio;
     const px=(vr.x-cr.x+vr.width/2)*c.width/cr.width,py=(vr.y-cr.y+(vr.height-vh)/2+vh*.75)*c.height/cr.height;
     const tools=document.querySelector('.overlay-tools').getBoundingClientRect();
     // The transport bar floats over the page (fixed); the video keeps its own box and the controls stay on it.
     return {same,bottom:getComputedStyle(document.querySelector('.playback')).position==='fixed'&&tools.top>=box.top&&tools.bottom<=box.bottom,ink:c.getContext('2d').getImageData(Math.floor(px),Math.floor(py),1,1).data[3]>0};
    });
    const dbg=await page.evaluate(()=>['video','videoOverlay','videoStage'].map(id=>{const r=document.getElementById(id).getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(Math.round)}).concat([document.querySelector('.replay-page').className,getComputedStyle(document.getElementById('videoStage')).height]));
    assert(result.same,`video and overlay bounds must match: ${viewport}/${mode}/${width} `+JSON.stringify(dbg));
    assert(result.bottom,'the transport bar floats (fixed) instead of pushing the video; overlay controls stay on the video');
    assert(result.ink,'projected path must align with the contained video after resizing');
   }
  }
  await page.setViewportSize({width:2200,height:1000});
  for(const width of [390,1440]){
   await page.setViewportSize({width,height:1000});await page.evaluate(()=>setReplayLayout('split'));
   const group=await page.locator('.overlay-tools').boundingBox(),panel=await page.locator('.camera-panel').boundingBox();
   assert(group.x>=panel.x&&group.x+group.width<=panel.x+panel.width,'height settings must fit narrow panels');
   await page.locator('#overlayHeightSettings').click();
   const popup=await page.locator('#overlayHeightDialog').boundingBox();assert(popup.x>=0&&popup.x+popup.width<=width);
   await page.locator('#overlayHeightClose').click();
  }
  await page.setViewportSize({width:2200,height:1000});
  const sizes=[];
  for(const width of [1420,1920]){
   await page.evaluate(width=>{setReplayLayout('split');applyLayoutWidth(width)},width);
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   sizes.push(await page.evaluate(()=>{
    const v=document.getElementById('video'),box=v.getBoundingClientRect(),road=document.querySelector('.road-wrap').getBoundingClientRect();
    const scale=Math.min(box.width/v.videoWidth,box.height/v.videoHeight);
    return {width:box.width,height:box.height,visibleWidth:v.videoWidth*scale,roadHeight:road.height};
   }));
  }
  assert(sizes[1].height>440&&sizes[1].height>sizes[0].height,'video height must grow beyond the former cap');
  assert(sizes[1].visibleWidth>sizes[0].visibleWidth*1.2,'the actual image must grow with the width slider');
  for(const size of sizes){assert(Math.abs(size.height-size.roadHeight)<1,'split panels must stay aligned');assert(Math.abs(size.width-size.visibleWidth)<1,'image should use the available panel width');}

  // Motion uses current samples while playback continues, and also settles while paused.
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>{
   pause();setReplayLayout('auto');
   document.getElementById('hideLabels').checked=true;document.getElementById('modelPath').checked=false;
   data.frames=Array.from({length:41},(_,i)=>({t:i*.05,id:i,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[{x:20,y:0,p:1}],
    overlay:{lanes:[],edges:[],path:[],heightDirection:[0,-.5,0],markers:[{kind:'model',index:0,point:[.3+i*.005,.8],projection:[.3+i*.005,.8,1]}]}}));
   const slider=document.getElementById('overlayHeightRange');slider.value=60;slider.dispatchEvent(new Event('input'));
   const height=document.getElementById('overlayHeight');if(height.getAttribute('aria-pressed')!=='true')height.click();
   setTime(0);
   const c=document.getElementById('videoOverlay').getContext('2d'),arc=c.arc.bind(c);
   window.overlayDraws=[];c.arc=(x,y,...rest)=>{overlayDraws.push({x,y,time:t});return arc(x,y,...rest)};
  });
  await page.emulateMedia({reducedMotion:'no-preference'});
  const settleOverlay=()=>page.waitForTimeout(320);
  // Pausing a native fade at its midpoint lets us check reversal without timing races.
  const fade=await page.evaluate(()=>{
   const button=document.getElementById('videoOverlayToggle'),layer=document.getElementById('videoOverlay');
   button.click();const a=layer.getAnimations()[0];a.pause();a.currentTime=100;
   const before=Number(getComputedStyle(layer).opacity);button.click();
   const after=Number(getComputedStyle(layer).opacity);
   return {before,after,visible:!layer.hidden};
  });
  assert(fade.before>0&&fade.before<1);assert(Math.abs(fade.after-fade.before)<.02,'fade reverses from its current opacity');assert(fade.visible);
  await settleOverlay();
  await page.evaluate(()=>{overlayDraws=[];document.getElementById('overlayHeight').click()});
  await settleOverlay();
  let draws=await page.evaluate(()=>overlayDraws);
  assert(draws.length>2,'paused height changes draw intermediate positions');
  assert(draws.some(p=>p.y>draws[0].y+1&&p.y<draws.at(-1).y-1),'height moves smoothly to ground');
  const idleCount=draws.length;await page.waitForTimeout(80);
  assert.equal(await page.evaluate(()=>overlayDraws.length),idleCount,'settled paused overlays do not keep redrawing');
  const groundY=draws.at(-1).y;
  await page.evaluate(()=>{setTime(0);overlayDraws=[];toggle();document.getElementById('overlayHeight').click()});
  await settleOverlay();
  draws=await page.evaluate(()=>overlayDraws);
  assert(await page.evaluate(()=>playing&&t>.2),'height motion must not pause playback');
  assert(draws.at(-1).x>draws[0].x,'motion keeps following the latest moving vehicle');
  assert(draws.at(-1).y<draws[0].y-5,'vehicle rises during playback');
  await page.evaluate(()=>pause());
  // Reverse a height change mid-flight and finish at the saved target, without a jump.
  // HARS: reversed when the change is observed between a quarter and three quarters of the way to the ground (the
  // ground position is the settled one drawn above), drawn and reversed in one task, instead of 90 ms after the start
  // with the last tick's drawing (on a loaded machine that was either too late or a stale position).
  const reverse=await page.evaluate(ground=>{
   overlayDraws=[];document.getElementById('overlayHeight').click();
   const start=overlayDraws.at(-1).y,span=ground-start,began=performance.now();
   for(;;){
    render();const before=overlayDraws.at(-1).y,moved=(before-start)/span;
    if(moved>=.25&&moved<=.75){document.getElementById('overlayHeight').click();return {start,ground,moved,before,after:overlayDraws.at(-1).y}}
    if(moved>.75||performance.now()-began>2000)return {start,ground,moved,missed:true};
   }
  },groundY);
  assert(Math.abs(reverse.ground-reverse.start)/4>=10,'the height change is long enough to show a jump '+JSON.stringify(reverse));
  assert(!reverse.missed,'the height change is reversed in flight '+JSON.stringify(reverse));
  assert(Math.abs(reverse.after-reverse.before)<10,'height reversal starts from the current position');
  await settleOverlay();
  // Switching reduced motion on settles an in-flight fade and height change immediately.
  await page.evaluate(()=>{document.getElementById('overlayHeight').click();document.getElementById('videoOverlayToggle').click()});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.waitForFunction(()=>document.getElementById('videoOverlay').hidden);
  assert.equal(await page.locator('#videoOverlay').evaluate(e=>e.getAnimations().length),0);
  await page.evaluate(()=>document.getElementById('videoOverlayToggle').click());
  assert(await page.locator('#videoOverlay').isVisible());
  assert.equal(await page.locator('#videoOverlay').evaluate(e=>e.getAnimations().length),0,'reduced motion shows overlay instantly');
  // A large high-density touch screen (a Fold's inner one): the canvas is drawn at no more than 2.4 million pixels and
  // still covers the stage; a mouse device with the same screen keeps the screen's own density.
  {const cdp=await page.context().newCDPSession(page),size=()=>page.evaluate(()=>{const c=document.getElementById('videoOverlay'),b=c.parentElement;return {px:c.width*c.height,full:Math.round(b.clientWidth*devicePixelRatio)*Math.round(b.clientHeight*devicePixelRatio),ratio:c.width/c.height,stage:b.clientWidth/b.clientHeight,coarse:matchMedia('(pointer:coarse)').matches}});
   const settle=async()=>{await page.evaluate(()=>dispatchEvent(new Event('resize')));await page.waitForTimeout(400)};
   await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});await cdp.send('Emulation.setEmitTouchEventsForMouse',{enabled:true,configuration:'mobile'});await cdp.send('Emulation.setDeviceMetricsOverride',{width:933,height:704,deviceScaleFactor:2.625,mobile:true});await settle();
   const touch=await size();assert(touch.coarse&&touch.full>2.6e6,'a touch screen whose stage passes the limit '+JSON.stringify(touch));
   assert(touch.px<=2.4e6*1.01&&touch.px>=2.4e6*.95&&Math.abs(touch.ratio-touch.stage)<.01,'the overlay canvas is capped and keeps the stage shape '+JSON.stringify(touch));
   await cdp.send('Emulation.setEmitTouchEventsForMouse',{enabled:false});await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:false});await cdp.send('Emulation.setDeviceMetricsOverride',{width:941,height:704,deviceScaleFactor:2.625,mobile:false});await settle();
   const mouse=await size();assert(!mouse.coarse&&mouse.px===mouse.full,'a mouse device keeps the full density '+JSON.stringify(mouse));
   await cdp.send('Emulation.clearDeviceMetricsOverride');await settle()}
   // 3D vehicle box heading: FF prefers modelV2.position tangent, LF/RF prefer confident laneLines tangent (falling back to position), with end clamping and NaN/zero-vector guards.
   {const boxHeadings=await page.evaluate(()=>{
     const basis=[[.5,.5,1],[1,0,0],[0,1,0]],xs=[0,5,10,15,20,25,30,35,40,45,50,55,60];
     const mkLine=(fn,offset=0)=>xs.map(x=>[x,fn(x)+offset,0]);
     const unit=(dx,dy)=>{const n=Math.hypot(dx,dy);return [dx/n,dy/n]};
     const headingOf=box=>{
      const [b0,,b2]=box,dx=(b2[2]-b0[2])/CCNC_CAR_LENGTH,dy=((b2[0]-.5*b2[2])-(b0[0]-.5*b0[2]))/CCNC_CAR_LENGTH;
      return [dx,dy];
     };
     const run=(targets,lp,lanes,position)=>{
      const frame={t:0,id:0,valid:true,lp,es:[],ccncTargets:targets};
      const overlay=buildReplayOverlay(frame,{basis,height:1.3,lanes,edges:[],position});
      return Object.fromEntries(overlay.markers.filter(m=>m.kind==='ccnc').map(m=>[targets[m.index].slot,{heading:headingOf(m.box),finite:m.box.every(p=>p&&p.length===3&&p.every(Number.isFinite))}]));
     };
     // 1. Curve road: FF follows path, LF/RF follow confident curved lanes; near/beyond far end clamps to [55, 60].
     const curveFn=x=>.008*x*x;
     const curveLanes=[-5.4,-1.8,1.8,5.4].map(o=>mkLine(curveFn,o));
     const curvePos=mkLine(curveFn,0);
     const curveMid=run([{slot:'LF',x:20-RADAR_TO_CAMERA,y:curveFn(20)-3.6},{slot:'FF',x:20-RADAR_TO_CAMERA,y:curveFn(20)},{slot:'RF',x:20-RADAR_TO_CAMERA,y:curveFn(20)+3.6}],[.9,.9,.9,.9],curveLanes,curvePos);
     const curveEnd=run([{slot:'FF',x:75-RADAR_TO_CAMERA,y:curveFn(60)},{slot:'LF',x:58-RADAR_TO_CAMERA,y:curveFn(58)-3.6}],[.9,.9,.9,.9],curveLanes,curvePos);
     // 2. Low-confidence lanes: lanes point straight/wrong, but lp < 0.5 forces LF/RF to fall back to curved modelV2.position.
     const straightLanes=[-5.4,-1.8,1.8,5.4].map(o=>mkLine(()=>0,o));
     const lowConf=run([{slot:'LF',x:20-RADAR_TO_CAMERA,y:-3.6},{slot:'FF',x:20-RADAR_TO_CAMERA,y:0},{slot:'RF',x:20-RADAR_TO_CAMERA,y:3.6}],[.2,.3,.4,.1],straightLanes,curvePos);
     // 3. Ego lane change: path angles right (dy/dx = 0.25) while lanes stay straight with high confidence -> FF turns with path, LF/RF stay straight.
     const lcPos=mkLine(x=>.25*x,0);
     const laneChange=run([{slot:'LF',x:20-RADAR_TO_CAMERA,y:-3.6},{slot:'FF',x:20-RADAR_TO_CAMERA,y:5},{slot:'RF',x:20-RADAR_TO_CAMERA,y:3.6}],[.85,.9,.9,.85],straightLanes,lcPos);
     const laneChangeInnerOnly=run([{slot:'LF',x:20-RADAR_TO_CAMERA,y:-3.6},{slot:'RF',x:20-RADAR_TO_CAMERA,y:3.6}],[.1,.9,.9,.1],straightLanes,lcPos);
     // 4. Fallbacks & NaN / zero-vector guards: FF falls back to lanes when path is empty; degenerate data falls back to [1, 0].
     const ffLaneFallback=run([{slot:'FF',x:20-RADAR_TO_CAMERA,y:curveFn(20)}],[.2,.9,.9,.2],curveLanes,[]);
     const degenerate=run([{slot:'LF',x:20-RADAR_TO_CAMERA,y:-3.6},{slot:'FF',x:20-RADAR_TO_CAMERA,y:0},{slot:'RF',x:20-RADAR_TO_CAMERA,y:3.6}],[NaN,.9,NaN,.9],[[[10,0,0],[10,5,0]],[[10,NaN,0],[20,0,0]],[],[[10,0,0],[10,0,0]]],[[10,0,0],[10,3,0],[NaN,1,0]]);
     // 5. The noisy standstill path is too short for a heading; use a confident lane or face forward.
     const stoppedTarget=[{slot:'FF',x:5-RADAR_TO_CAMERA,y:0}];
     const stoppedPath=[[0,0,0],[.11,.04,0],[.07,-.02,0],[.19,-.04,0]];
     const nearStraightLanes=[-5.4,-1.8,1.8,5.4].map(o=>mkLine(x=>.002*x,o));
     const stoppedLane=run(stoppedTarget,[.2,.9,.8,.2],nearStraightLanes,stoppedPath);
     const stoppedLowConf=run(stoppedTarget,[.2,.3,.4,.2],nearStraightLanes,stoppedPath);
     const stoppedNoLanes=run(stoppedTarget,[],[],stoppedPath);
     return {
      curveMid,curveEnd,lowConf,laneChange,laneChangeInnerOnly,ffLaneFallback,degenerate,
      stoppedLane,stoppedLowConf,stoppedNoLanes,expStoppedLane:unit(5,.01),
      expMid:unit(5,curveFn(25)-curveFn(20)),
      expEnd:unit(5,curveFn(60)-curveFn(55)),
      expLc:unit(5,.25*5)
     };
    });
    const close=(a,b,msg)=>{assert(Math.hypot(a[0]-b[0],a[1]-b[1])<1e-5,`${msg}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`)};
    for(const slot of ['LF','FF','RF'])close(boxHeadings.curveMid[slot].heading,boxHeadings.expMid,`curve mid ${slot}`);
    close(boxHeadings.curveEnd.FF.heading,boxHeadings.expEnd,'FF clamps tangent at far end');
    close(boxHeadings.curveEnd.LF.heading,boxHeadings.expEnd,'LF clamps tangent near far end');
    for(const slot of ['LF','FF','RF'])close(boxHeadings.lowConf[slot].heading,boxHeadings.expMid,`low-confidence lane fallback ${slot}`);
    close(boxHeadings.laneChange.FF.heading,boxHeadings.expLc,'FF follows ego lane-change path');
    close(boxHeadings.laneChange.LF.heading,[1,0],'LF stays aligned to straight lane during ego lane change');
    close(boxHeadings.laneChange.RF.heading,[1,0],'RF stays aligned to straight lane during ego lane change');
    close(boxHeadings.laneChangeInnerOnly.LF.heading,[1,0],'LF uses confident inner lane when outer lane confidence is low');
    close(boxHeadings.laneChangeInnerOnly.RF.heading,[1,0],'RF uses confident inner lane when outer lane confidence is low');
    close(boxHeadings.ffLaneFallback.FF.heading,boxHeadings.expMid,'FF falls back to lane tangent when position is empty');
    for(const slot of ['LF','FF','RF']){assert(boxHeadings.degenerate[slot].finite,`degenerate ${slot} box remains finite`);close(boxHeadings.degenerate[slot].heading,[1,0],`degenerate ${slot} falls back to [1,0]`)}
    close(boxHeadings.stoppedLane.FF.heading,boxHeadings.expStoppedLane,'stopped FF follows confident lanes');
    close(boxHeadings.stoppedLowConf.FF.heading,[1,0],'stopped FF faces forward with low-confidence lanes');
    close(boxHeadings.stoppedNoLanes.FF.heading,[1,0],'stopped FF faces forward without lanes');
   }
  assert.deepEqual(errors,[]);
  assert.deepEqual(differences,[],'overlay RGBA and composite '+JSON.stringify(differences));
  console.log('PASS: overlay drawing/layout, playback and paused motion, reversal, reduced motion, missing calibration and saved settings');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
