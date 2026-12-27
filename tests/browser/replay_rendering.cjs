const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {assertRecordedTimeLayout,settleLayout}=require('./browser-helpers.cjs');
const frames=Array.from({length:41},(_,id)=>({t:id/20,id,valid:true,egoSpeedKph:40+id,lanes:[],edges:[],lp:[.1,.2,.3,.4].map(n=>n+id/100),laneY0:[id===14?null:id/10,1,-1,-2],es:[],leads:[],
 radarTargets:[{group:'center',index:0,x:20+id,y:0,yRel:0,vRel:-1,trackId:1,radar:true}],
 liveTracksValid:true,liveTracksDeltaMs:2,liveTracks:[{trackId:1,x:30+id,y:0,yRel:0,vRel:-1,source:'radar',trackState:'tracked',measured:true}],
 roadSignals:{blindspotLeft:true},overlay:{lanes:[],edges:[],path:[[.5,.6],[.5,.9]],markers:[]}}));
// Recorded at 16:02:10 KST with the device clock at 23:43:26 of the day before.
const CLOCK_SHIFT=58724,SLOW_START=Date.parse('2026-12-20T23:43:26+09:00')/1000;
async function checkRecordedClock(browser){
 const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Seoul'}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));await page.route('https://rv.test/**',serve);
 // The library list in serve() is empty, so the clock comes from the replay's own response.
 const shown=async(id,time,iso)=>{
  await page.waitForFunction(id=>location.pathname.includes('/'+id+'/')&&document.querySelector('#play')?.disabled===false,id);
  await page.waitForFunction(time=>document.getElementById('recordedTime')?.textContent===time,time,{timeout:5000}).catch(async()=>
   assert.equal(await page.locator('#recordedTime').textContent(),time,id));
  assert.equal(await page.locator('#recordedTime').getAttribute('datetime'),iso);
 };
 const slow=['slow','16:02:10','2026-12-21T07:02:10.000Z'],normal=['one','12:33:20','2025-11-06T03:33:20.000Z'];
 await page.goto('https://rv.test/view/slow/');await shown(...slow);
 for(const step of [normal,slow]){
  await page.evaluate(id=>goToLog({id}),step[0]);await shown(...step);
 }
 assert.deepEqual(errors,[]);await context.close();
 console.log('PASS: the recorded time follows the drive when the device clock was wrong');
}
// The clock is right below the title while the controls are up and in the corner without them, on every kind of screen,
// and only a transform takes it there.
async function checkClockPlace(browser){
 for(const [width,height,touch] of [[360,780,true],[390,844,true],[820,900,true],[844,390,true],[1440,900,false]]){
  const context=await browser.newContext({viewport:{width,height},isMobile:touch,hasTouch:touch,timezoneId:'Asia/Seoul'}),page=await context.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));await page.route('https://rv.test/**',serve);
  await page.goto('https://rv.test/view/one/');await page.locator('#play:enabled').waitFor();
  await page.waitForFunction(()=>document.getElementById('video').readyState>=1);
  // The gear and gap at the lower left are there too.
  await page.evaluate(()=>{for(const f of data.frames)f.gap=2;render()});await page.locator('#videoGap').waitFor({state:'visible'});
  const controls=async up=>{
   await page.evaluate(up=>{document.body.classList.remove('hud-awake');document.getElementById('play').dataset.playing=String(!up)},up);
   await page.waitForFunction(up=>document.body.classList.contains('hud-idle')!==up,up);
   await settleLayout(page);await assertRecordedTimeLayout(page);
   return page.evaluate(()=>{const box=q=>{const r=document.querySelector(q).getBoundingClientRect(),s=document.getElementById('videoStage').getBoundingClientRect();return [r.left-s.left,r.top-s.top,r.right-s.left,r.bottom-s.top].map(n=>Math.round(n*10)/10)};
    return {clock:box('#recordedTime'),title:box('.video-title'),layout:[recordedTime.offsetLeft,recordedTime.offsetTop]}});
  };
  const shown=await controls(true),hidden=await controls(false),again=await controls(true),label=`${width}x${height}`;
  assert(shown.clock[1]>=shown.title[3],`${label}: below the title ${JSON.stringify(shown)}`);
  assert.deepEqual(hidden.clock.slice(0,2),shown.layout,`${label}: back in the corner ${JSON.stringify({shown,hidden})}`);
  assert.deepEqual(hidden.layout,shown.layout,`${label}: moved without layout`);
  assert.deepEqual(again,shown,`${label}: below the title again`);
  console.log(`CLOCK ${label} title ${shown.title} shown ${shown.clock} hidden ${hidden.clock}`);
  assert.deepEqual(errors,[]);await context.close();
 }
}
async function serve(route){
 const p=new URL(route.request().url()).pathname;
 if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
 if(p.endsWith('/telemetry'))return route.fulfill({status:404,json:{error:'none'}});
 if(p==='/api/logs')return route.fulfill({json:{logs:[]}});
 if(p.endsWith('/slow/data'))return route.fulfill({headers:{'X-RoadViewer-Clock-Shift':String(CLOCK_SHIFT)},json:{route:'test',key:'slow-clock',timelineStartedAt:SLOW_START,duration:2,warnings:[],video:{start:0,duration:2},frames}});
 if(p.endsWith('/data'))return route.fulfill({json:{route:'test',key:'render-audit',timelineStartedAt:1762400000,duration:2,warnings:[],video:{start:0,duration:2},frames}});
 if(p.endsWith('/video'))return route.fulfill({body:fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),contentType:'video/mp4'});
 const name=p.startsWith('/view/')?'index.html':p.replace('/assets/','');
 if(name==='app.js'&&process.env.RV_AUDIT_BASELINE)return route.fulfill({body:require('child_process').execFileSync('git',['show','HEAD:roadviewer/app/web/app.js']),contentType:'application/javascript'});
 return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.png')?'image/png':'image/svg+xml'});
}
async function checkReadouts(page){
 const selectors=['#time .time-now','#recordedTime','#egoSpeed','#frame','#lane0','#left','#right','#lane3','.bookmark-time'];
 const cdp=await page.context().newCDPSession(page);
 await cdp.send('Accessibility.enable');
 const seek=async time=>{
  await page.evaluate(time=>setTime(time),time);
  await page.waitForFunction(time=>!v.seeking&&Math.abs(v.currentTime-time)<.001,time);
 };
 await seek(0);
 await page.locator('#laneTab').click();
 assert.equal(await page.locator('#lane0').textContent(),'10.0%');
 await page.evaluate(selectors=>{
  window.readoutAudit=selectors.map(selector=>{
   const matches=document.querySelectorAll(selector),el=matches[0],node=el?.firstChild;
   if(matches.length!==1||node?.nodeType!==Node.TEXT_NODE||node.nextSibling)throw Error(selector);
   const records=[],observer=new MutationObserver(batch=>records.push(...batch));
   observer.observe(el,{subtree:true,characterData:true,childList:true});
   return {selector,el,node,initial:node.data,observer,records};
  });
  toggle();
 },selectors);
 await page.waitForFunction(()=>t>=1.2);
 const changes=await page.evaluate(()=>{
  pause();
  const results=readoutAudit.map(({selector,el,node,initial,observer,records})=>{
   records.push(...observer.takeRecords());observer.disconnect();
   return {selector,same:el.isConnected&&el===document.querySelector(selector)&&node===el.firstChild&&!node.nextSibling,
    changed:node.data!==initial,writes:records.filter(r=>r.type==='characterData').length,children:records.filter(r=>r.type==='childList').length};
  });
  delete window.readoutAudit;return {results,time:t};
 });
 assert(changes.time<2);
 for(const r of changes.results)assert(r.same&&r.changed&&r.writes>0&&!r.children,JSON.stringify(r));
 assert.match(await page.locator('.bookmark-time').textContent(),/^0:01\./);
 await seek(1.25);
 const local=await page.evaluate(()=>new Date(1762400001000).toTimeString().slice(0,8));
 const expected=['0:01.25',local,'65.0','FRAME 25','35.0%','45.0%','55.0%','65.0%'];
 assert.deepEqual(await page.evaluate(s=>s.map(q=>document.querySelector(q).textContent),selectors.slice(0,-1)),expected);
 assert.equal(await page.locator('#recordedTime').getAttribute('datetime'),new Date(1762400001000).toISOString());
 assert.equal(await page.locator('#time .time-total').textContent(),'0:02.00');
 const tree=async()=>(await cdp.send('Accessibility.getFullAXTree')).nodes.filter(n=>!n.ignored);
 const nodes=await tree(),button=nodes.find(n=>n.role.value==='button'&&n.name.value==='0:01.25 / 0:02.00 · 눌러서 전체 길이 표시/숨기기');
 assert.equal(button?.properties.find(p=>p.name==='pressed')?.value.value,'false');
 const slider=nodes.find(n=>n.role.value==='slider'&&n.name.value==='구간 시간');
 assert(Math.abs(slider?.value.value-1.25)<.001);
 const exposed=(nodes,text)=>nodes.some(n=>n.role.value==='StaticText'&&n.name.value===text);
 for(const text of expected.slice(1))assert(exposed(nodes,text),'missing accessible readout '+text);
 await page.locator('#bookmarkOpen').click();
 assert.equal(await page.locator('.bookmark-time').textContent(),'0:01.25');
 await page.locator('.bookmark-title').fill('test');
 await seek(.5);
 assert.equal(await page.locator('.bookmark-time').textContent(),'0:01.25');
 await page.locator('.bookmark-now').click();
 assert.equal(await page.locator('.bookmark-time').textContent(),'0:00.50');
 assert(exposed(await tree(),'0:00.50'));
 await page.locator('.bookmark-close').click();await cdp.detach();
 const transitions=await page.evaluate(()=>{
  const el=document.createElement('div'),observer=new MutationObserver(()=>{});
  setTextIfChanged(el,0);const zero=el.textContent;
  observer.observe(el,{subtree:true,characterData:true,childList:true});
  setTextIfChanged(el,'0');const writes=observer.takeRecords().length;observer.disconnect();
  setTextIfChanged(el,null);const empty=!el.firstChild;
  el.append('a',document.createElement('small'));setTextIfChanged(el,'b');
  const lane=document.getElementById('lane0'),mode=document.getElementById('boundaryDistance');
  mode.click();const unit=lane.querySelector('small.unit');setTime(.6);
  const reused=!!unit&&unit===lane.lastChild;
  setTime(.7);const missing=lane.textContent;mode.click();
  return {zero,writes,empty,mixed:el.innerHTML,reused,missing,probability:lane.innerHTML};
 });
 assert.deepEqual(transitions,{zero:'0',writes:0,empty:true,mixed:'b',reused:true,missing:'—',probability:'24.0%'});
 console.log('READOUTS '+JSON.stringify(changes));
}
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));await page.route('https://rv.test/**',serve);
  await page.addInitScript(()=>{
   let stamp=null;window.drawAudit={map:[],overlay:[],callbacks:[]};
   const request=window.requestAnimationFrame,clear=CanvasRenderingContext2D.prototype.clearRect;
   window.requestAnimationFrame=fn=>request(time=>{stamp=time;drawAudit.callbacks.push(time);try{fn(time)}finally{stamp=null}});
   CanvasRenderingContext2D.prototype.clearRect=function(...args){const list=this.canvas.id==='road'?'map':this.canvas.id==='videoOverlay'?'overlay':null;if(list)drawAudit[list].push(stamp);return clear.apply(this,args)};
  });
  await page.goto('https://rv.test/view/one/');await page.locator('#play:enabled').waitFor();
  await page.waitForFunction(()=>document.getElementById('video').readyState>=2);await settleLayout(page);
  // Pure observation: count RAF callbacks and overlay clears while the model updates at 20 Hz and BSD is animated.
  await page.evaluate(()=>{setTime(0);drawAudit.map=[];drawAudit.overlay=[];drawAudit.callbacks=[];
   window.foldedReplayMutations=0;for(const id of ['radarRows','rawRows'])new MutationObserver(records=>foldedReplayMutations+=records.length).observe(document.getElementById(id),{childList:true,subtree:true,characterData:true});
  });await page.locator('#play').click();
  await page.waitForFunction(()=>t>=.8);await page.locator('#play').click();
  const measurement=await page.evaluate(()=>{
   const counts=list=>{const bins=new Map();for(const time of list)if(time!==null)bins.set(time,(bins.get(time)||0)+1);return {calls:list.length,frames:bins.size,maxPerFrame:Math.max(0,...bins.values()),duplicateFrames:[...bins.values()].filter(n=>n>1).length}};
   return {raf:counts(drawAudit.callbacks),overlay:counts(drawAudit.overlay),map:counts(drawAudit.map)};
  });console.log('DRAW_MEASUREMENT '+JSON.stringify(measurement));
  if(process.env.RV_MEASURE_ONLY)return;
  assert.equal(measurement.overlay.duplicateFrames,0,'one overlay draw at most per animation frame during playback');
  if(process.env.RV_AUDIT_CASE!=='fullscreen'){
  assert.equal(await page.evaluate(()=>foldedReplayMutations),0,'folded rows never mutate during playback');
  // A folded table does no row work, including while the replay clock advances.
  await page.evaluate(()=>{window.rowMutations={radarRows:0,rawRows:0};for(const id of Object.keys(rowMutations))new MutationObserver(records=>rowMutations[id]+=records.length).observe(document.getElementById(id),{childList:true,subtree:true,characterData:true});for(const time of [.1,.2,.3])setTime(time)});
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
  assert.deepEqual(await page.evaluate(()=>rowMutations),{radarRows:0,rawRows:0},'folded tables never mutate');
  for(const id of ['radarRows','rawRows']){
   await page.evaluate(()=>setTime(.3));
   await page.locator('#'+id).evaluate(e=>e.closest('details').open=true);
   const expected=id==='radarRows'?'26.00':'36.00';await page.waitForFunction(([id,expected])=>document.getElementById(id).rows[0]?.cells[1]?.textContent===expected,[id,expected]);
   assert(await page.locator('#'+id).evaluate(e=>{const row=e.rows[0],cell=row.cells[1];setTime(.4);return e.rows[0]===row&&e.rows[0].cells[1]===cell}),'rows and cells reused '+id);
   await page.locator('#'+id).evaluate(e=>e.closest('details').open=false);
  }
  // Add/remove rows, then an empty-state row, then data again without retaining stale cells or colspans.
  const rows=await page.evaluate(async()=>{
   const table=document.getElementById('radarRows');table.closest('details').open=true;await new Promise(r=>setTimeout(r,0));
   const f=data.frames[idx],saved=f.radarTargets,first=table.rows[0];f.radarTargets=[...saved,{...saved[0],trackId:2,index:1}];render();const added=table.rows.length===2&&table.rows[0]===first;
   f.radarTargets=[];render();const empty=table.rows.length===1&&table.rows[0].cells.length===1&&table.rows[0].cells[0].colSpan===6;
   f.radarTargets=saved;render();return {added,empty,restored:table.rows[0].cells.length===6&&table.rows[0].cells[0].colSpan===1};
  });assert.deepEqual(rows,{added:true,empty:true,restored:true});
  if(process.env.RV_AUDIT_SHOTS){
   fs.mkdirSync(process.env.RV_AUDIT_SHOTS,{recursive:true});
   await page.locator('#rawRows').evaluate(e=>e.closest('details').open=true);
   for(const colorScheme of ['dark','light']){await page.emulateMedia({colorScheme});await settleLayout(page);await page.screenshot({path:require('path').join(process.env.RV_AUDIT_SHOTS,`tables-${colorScheme}.png`),fullPage:true})}
   await page.locator('#rawRows').evaluate(e=>e.closest('details').open=false);
  }
  await page.locator('#radarRows').evaluate(e=>e.closest('details').open=false);
  }
  // The hidden map stays idle in video fullscreen; HUD and overlay still follow the current model sample.
  await page.locator('#fullscreenButton').click();await page.waitForFunction(()=>document.fullscreenElement);
  const full=await page.evaluate(()=>{drawAudit.map=[];drawAudit.overlay=[];for(const time of [.5,.6,.7])setTime(time);return {map:drawAudit.map.length,overlay:drawAudit.overlay.length,speed:document.getElementById('egoSpeed').textContent}});
  assert.equal(full.map,0,'no map drawing in fullscreen');assert(full.overlay>0,'overlay remains live');assert.equal(full.speed,'54.0','HUD remains live');
  if(process.env.RV_AUDIT_SHOTS)for(const colorScheme of ['dark','light']){await page.emulateMedia({colorScheme});await settleLayout(page);await page.screenshot({path:require('path').join(process.env.RV_AUDIT_SHOTS,`fullscreen-${colorScheme}.png`)})}
  await page.evaluate(()=>{setTime(0);drawAudit.map=[];drawAudit.overlay=[];toggle()});await page.waitForFunction(()=>t>=.5);
  const playback=await page.evaluate(()=>{pause();return {map:drawAudit.map.length,overlay:drawAudit.overlay.length}});
  assert.equal(playback.map,0,'fullscreen playback never draws the map');assert(playback.overlay>0,'fullscreen playback keeps drawing the overlay');
  await page.evaluate(()=>{drawAudit.map=[];return document.exitFullscreen()});await page.waitForFunction(()=>drawAudit.map.length>0);
  // Crowded traffic on the map: the followed lead (선택) and FF always get their labels first, the others still show
  // wherever they fit, and no two label backgrounds overlap.
  const crowd=await page.evaluate(()=>{
   for(const box of document.querySelectorAll('.road-panel input[type=checkbox]'))if(['hideLabels','boxLabelsBelow'].includes(box.id))box.checked=false;
   for(const id of ['leads','ccncTargets','boxLabels'])if(document.getElementById(id))document.getElementById(id).checked=true;
   for(const style of Object.values(targetStyle))if(document.getElementById(style.toggle))document.getElementById(style.toggle).checked=true;
   const f=data.frames[idx];
   f.selected={x:30,y:0,yRel:0,vRel:-1,radar:true};
   f.leads=[0,1,2].map(i=>({x:29+i,y:.3*i,p:.9}));
   f.radarTargets=[...[0,1,2].map(i=>({group:'center',index:i,x:30+i*.6,y:-.2*i,yRel:.2*i,vRel:-1,trackId:10+i,radar:true})),...[0,1].map(i=>({group:'left',index:i,x:31+i,y:2+.3*i,yRel:-2,vRel:0,trackId:20+i,radar:true})),...[0,1].map(i=>({group:'right',index:i,x:29+i,y:-2-.3*i,yRel:2,vRel:0,trackId:30+i,radar:true}))];
   f.ccncTargets=[{slot:'FF',x:31,y:0,yRel:0,vRel:-1},{slot:'LF',x:30,y:3,yRel:-3,vRel:0},{slot:'RF',x:32,y:-3,yRel:3,vRel:0}];
   const ctx=document.getElementById('road').getContext('2d'),texts=[],boxes=[],fill=ctx.fillText,round=ctx.roundRect;
   ctx.fillText=function(text,...rest){texts.push(String(text));return fill.call(this,text,...rest)};
   ctx.roundRect=function(x,y,w,h,r){if(r===6)boxes.push({l:x,t:y,r:x+w,b:y+h});return round.call(this,x,y,w,h,r)};
   render();delete ctx.fillText;delete ctx.roundRect;
   const labels=texts.filter(t=>/ · /.test(t));
   const overlaps=boxes.some((a,i)=>boxes.some((b,j)=>j>i&&a.l<b.r&&a.r>b.l&&a.t<b.b&&a.b>b.t));
   return {labels,count:boxes.length,overlaps,targets:f.leads.length+1+f.radarTargets.length+f.ccncTargets.length};
  });
  assert(crowd.labels.some(t=>t.startsWith('선택 · ')),'the followed lead keeps its label: '+crowd.labels);
  assert(crowd.labels.some(t=>t.startsWith('FF · ')),'FF keeps its label: '+crowd.labels);
  assert(!crowd.overlaps,'label boxes do not overlap');
  if(process.env.RV_AUDIT_SHOTS)for(const scheme of ['light','dark']){await page.emulateMedia({colorScheme:scheme});await page.evaluate(()=>render());await page.locator('#road').screenshot({path:require('path').join(process.env.RV_AUDIT_SHOTS,'labels-'+scheme+'.png')})}
  console.log('CROWD '+crowd.count+' of '+crowd.targets);assert(crowd.count>=8,`as many labels as fit are still shown (${crowd.count} of ${crowd.targets})`);
  // #seekPlayed uses compositor-only scaleX while staying synced with #seek across start, middle, end, and backward seeks.
  const seekCheck=await page.evaluate(()=>{
   const seek=document.getElementById('seek'),played=document.getElementById('seekPlayed'),track=played.parentElement;
   const trackW=track.getBoundingClientRect().width;
   return [0,1,2,.5].map(time=>{
    setTime(time);
    const ratio=data.duration>0?Math.max(0,Math.min(1,t/data.duration)):0;
    return {t,ratio,value:seek.valueAsNumber,inlineW:played.style.width,inlineT:played.style.transform,
     width:played.getBoundingClientRect().width,expectedW:trackW*ratio};
   });
  });
  for(const s of seekCheck){
   assert.equal(s.inlineW,'',`#seekPlayed does not animate width: ${JSON.stringify(s)}`);
   assert(s.inlineT.startsWith('scaleX('),`#seekPlayed uses scaleX transform: ${JSON.stringify(s)}`);
   assert(Math.abs(s.value-s.t)<1e-3,`#seek value synced at ${s.t}: ${JSON.stringify(s)}`);
   assert(Math.abs(s.width-s.expectedW)<=1.5,`#seekPlayed visual width matches ratio at ${s.t}: ${JSON.stringify(s)}`);
  }
  await checkReadouts(page);
  await checkRecordedClock(browser);
  await checkClockPlace(browser);
  assert.deepEqual(errors,[]);console.log('PASS: map labels by priority in traffic, folded tables, current values on open, row/cell reuse and empty states; fullscreen map suppression, live overlay/HUD and redraw on exit');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
