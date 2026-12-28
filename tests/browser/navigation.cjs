const fs=require('fs'),os=require('os'),path=require('path'),assert=require('node:assert/strict'),{spawn}=require('child_process'),{once,EventEmitter}=require('events'),{chromium}=require('playwright');
// Use a fresh context without openRouteGroups so the first unfold really streams its rows.
async function checkDetachedLibrary(browser,base,ids){
 const context=await browser.newContext(),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 const logs=Array.from({length:26},(_,i)=>({id:ids[i]||'extra-'+i,name:`00000395--0d0eda17c5 / 구간 ${i}`,status:'ready',thumbnail:i===0,uploaded:100-i,bytes:1,prepared_bytes:1}));
 let release;
 const held=new Promise(resolve=>{release=resolve});
 await page.route('**/api/logs**',async route=>{
  const p=new URL(route.request().url()).pathname;
  if(p.endsWith('/api/logs'))return route.fulfill({json:{logs,max_upload_mb:512,storage_used_bytes:2,concurrency:1}});
  if(p.endsWith('/thumbnail')){
   await held;
   return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'});
  }
  if(p.endsWith('/data'))return route.fulfill({json:{route:'first',key:'nav',duration:2,warnings:[],video:null,frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[]}]}});
  if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[]}});
  return route.continue();
 });
 await page.route(/\/assets\/page-library\.js(?:\?|$)/,async route=>{
  const response=await route.fetch(),source=await response.text();
  await route.fulfill({response,body:source.replace('export function mount(env) {',`export function mount(env) {
   globalThis.mounts=(globalThis.mounts||0)+1;
   env.onPageDispose(()=>globalThis.disposals=(globalThis.disposals||0)+1);
   // Keep the background builder from finishing before the first click.
   env.requestIdleCallback=()=>0;`)});
 });
 const replay=base+'view/'+ids[0]+'/';
 const thumbStarted=page.waitForRequest(r=>r.url().includes('/thumbnail?'));
 await page.goto(base,{waitUntil:'domcontentloaded'});
 const card=page.locator('.log-route').first();
 await card.locator('.route-thumb img').waitFor({state:'attached'});await thumbStarted;
 // A same-page pop while the replay fragment is pending must cancel the candidate.
 const fragment=replay+'?fragment=1';
 let releaseFragment;
 const pending=new Promise(resolve=>{releaseFragment=resolve});
 await page.route(fragment,async route=>{await pending;await route.continue().catch(()=>{})},{times:1});
 await page.evaluate(()=>history.pushState(history.state,'','#logs'));
 const requested=page.waitForRequest(fragment);
 // A click inside the summary would prepare the rows before the chunk test.
 await page.evaluate(url=>{
  const a=document.createElement('a');a.href=url;document.querySelector('.library-page').append(a);a.click();a.remove();
 },replay);
 await requested;
 const aborted=page.waitForEvent('requestfailed',request=>request.url()===fragment);
 await page.goBack();await page.waitForURL(base);releaseFragment();await aborted;
 assert(await card.isVisible());assert.equal(await page.locator('#pageHost > *').count(),1);
 const count=await card.evaluate(card=>{
  window.savedCard=card;window.savedRoot=card.closest('.library-page');window.savedImg=card.querySelector('.route-thumb img');
  card.querySelector('.log-route-chevron').click();
  // Leave the fold in flight even on a slow server.
  for(const motion of card.getAnimations({subtree:true}))motion.pause();
  if(!card.classList.contains('is-folding'))throw Error('expected a running fold');
  document.activeElement.blur();card.querySelector('.log-row .replay').click();
  return card.querySelectorAll('.log-row').length;
 });
 assert(count>0&&count<26,'first chunk '+count);
 await page.waitForURL(replay);
 assert(await page.evaluate(()=>!savedRoot.isConnected&&savedCard.open&&!savedCard.matches('.is-folding,.is-closing')&&!savedCard.style.overflow));
 release();
 await page.waitForFunction(()=>savedImg.naturalWidth&&savedImg.parentNode.classList.contains('has-thumb'));
 await page.goBack();await page.waitForURL(base);
 await page.waitForFunction(()=>savedCard.querySelectorAll('.log-row').length===26);
 assert(await page.evaluate(()=>savedRoot===document.querySelector('.library-page')&&document.activeElement===document.body&&
  savedImg===savedCard.querySelector('.route-thumb.has-thumb img')&&new Set([...savedCard.querySelectorAll('.log-row')].map(e=>e.dataset.id)).size===26));
 logs[0].thumbnail_version=2;
 await page.locator('#refresh').click();
 await page.waitForFunction(()=>savedCard.querySelector('.route-thumb.has-thumb img')?.src.includes('t=2'));
 assert(await page.evaluate(()=>{savedImg.onerror();return !!savedCard.querySelector('.route-thumb.has-thumb img')?.naturalWidth}));
 await card.locator('.log-row .replay').first().click();await page.waitForURL(replay);
 await page.locator('.replay-page').evaluate((root,url)=>{const a=document.createElement('a');a.href=url;root.append(a);a.click()},base+'?fresh=1');
 await page.waitForURL(base+'?fresh=1');await card.waitFor();
 assert.deepEqual(await page.evaluate(()=>[mounts,disposals,savedRoot.isConnected,document.querySelectorAll('#pageHost > *').length]),[2,1,false,1]);
 assert.deepEqual(await page.evaluate(()=>{
  const ids=[...document.querySelectorAll('#pageHost [id]')].map(node=>node.id);
  return ids.filter((id,i)=>ids.indexOf(id)!==i);
 }),[]);
 assert.deepEqual(errors,[]);
 await context.close();
}
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rv-navigation-')),ids=['a'.repeat(32),'b'.repeat(32)];
 for(const id of ids){fs.mkdirSync(path.join(dir,id));fs.writeFileSync(path.join(dir,id,'meta.json'),JSON.stringify({id,status:'unconverted',auto_excluded:true,name:id,uploaded:1,files:{}}))}
 const python=spawn(process.env.RV_PYTHON||'python',['-u','-c',`
import sys
sys.path.insert(0,'roadviewer/app')
import server
from werkzeug.serving import make_server
from werkzeug.middleware.dispatcher import DispatcherMiddleware
server.app.logger.disabled=True
http=make_server('127.0.0.1',0,DispatcherMiddleware(server.app,{'/api/hassio_ingress/test':server.app}),threaded=True)
print('READY '+str(http.server_port),flush=True)
http.serve_forever()
`],{env:{...process.env,RV_DATA:dir,RV_INGRESS_ONLY:'0'},stdio:['ignore','pipe','pipe']});
 let stderr='';python.stderr.on('data',x=>stderr+=x);
 let browser;
 try{
  const port=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Test server timeout: '+stderr)),15000);python.once('exit',code=>{clearTimeout(timer);reject(Error('Test server exit '+code+': '+stderr))});python.stdout.on('data',x=>{const m=/READY (\d+)/.exec(String(x));if(m){clearTimeout(timer);resolve(Number(m[1]))}})});
  browser=require('./browser-helpers.cjs').keepControls(await chromium.launch({headless:true}));
  await checkDetachedLibrary(browser,`http://127.0.0.1:${port}/`,ids);
  require('./browser-helpers.cjs').openRouteGroups(browser);
  for(const {width,prefix} of [{width:390,prefix:'/api/hassio_ingress/test'},{width:1024,prefix:''},{width:1440,prefix:''}]){
   const context=await browser.newContext({viewport:{width,height:844},hasTouch:width<1200,isMobile:width<1200});
   const page=await context.newPage(),errors=[],documents=[],videoRequests=[],replayFragments=[],listValidators=[];
   let listReads=0,listVersion=1,listNotModified=0,progressReads=0,delayData=false,releaseData,holdList=false,releaseList;
   let holdCopy=false,releaseCopy;
   const requests=new EventEmitter();
   const base=`http://127.0.0.1:${port}${prefix}/`;
   if(width===390)await page.route(/\/assets\/page-replay\.js(?:\?|$)/,async route=>{
    const response=await route.fetch(),source=await response.text();
    await route.fulfill({response,body:source.replace('export function mount(env) {',"export function mount(env) {\nif(globalThis.failReplayMount)throw Error('fixture replay mount failed');")});
   });
   const driveLogs=[...ids,...Array.from({length:24},(_,i)=>`extra-${i}`)].map((id,i)=>({id,name:`00000395--0d0eda17c5 / 구간 ${i}`,status:i<ids.length?'ready':'unconverted',pinned:true,tags:[{name:'야간',color:'mint'}],uploaded:100-i,bytes:1,prepared_bytes:1}));
   page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{
    if(r.isNavigationRequest())documents.push(r.url());
    if(r.url().includes('/view/')&&r.url().endsWith('?fragment=1'))replayFragments.push(r.url());
   });
   await page.route('**/api/logs**',async r=>{
    const p=new URL(r.request().url()).pathname;
    if(p.endsWith('/api/logs')){
     listReads++;const etag=`"list-${listVersion}"`,validator=r.request().headers()['if-none-match'];listValidators.push(validator);
     if(holdList)await new Promise(resolve=>{releaseList=resolve;requests.emit('list-held')});
     if(validator===etag){listNotModified++;return r.fulfill({status:304})}
     return r.fulfill({headers:{etag},json:{logs:driveLogs.concat({id:'c'.repeat(32),name:'processing',status:'processing',uploaded:0,bytes:1,prepared_bytes:listVersion,progress:{stage:listVersion===1?'log_read':'video_convert',frames:100,percent:50}}),max_upload_mb:512,storage_used_bytes:2,concurrency:1}});
    }
    if(p.endsWith('/data')){
     if(delayData)await new Promise(resolve=>{releaseData=resolve;requests.emit('data-held')});
     await r.fulfill({json:{route:p.includes(ids[0])?'first':'second',key:'nav',duration:2,warnings:[],video:{start:0,duration:2},frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[]}]}}).catch(()=>{});requests.emit('data-finished');return;
    }
    if(p.endsWith('/video')&&holdCopy&&r.request().headers()['x-roadviewer-whole-video']){
     await new Promise(resolve=>{releaseCopy=resolve;requests.emit('copy-held')});
     await r.fulfill({body:fs.readFileSync(process.env.RV_TEST_VIDEO),contentType:'video/mp4'}).catch(()=>{});
     requests.emit('copy-released');return;
    }
    if(p.endsWith('/video')){videoRequests.push(p);if(!p.startsWith(prefix+'/api/logs/'))return r.fulfill({status:404,body:'Outside ingress'});return r.fulfill({body:fs.readFileSync(process.env.RV_TEST_VIDEO||'/tmp/roadviewer-test.mp4'),contentType:'video/mp4'});}
    return r.continue();
   });
   await page.route('**/api/progress',r=>{progressReads++;return r.fulfill({json:{progress:{}}})});
   await page.addInitScript(()=>{
    const create=URL.createObjectURL,revoke=URL.revokeObjectURL;
    const nativeFetch=window.fetch,released=new Set();window.copyAborts=0;
    window.fetch=(input,options)=>{
     if(options?.headers?.['X-Roadviewer-Whole-Video'])options.signal.addEventListener('abort',()=>copyAborts++);
     return nativeFetch(input,options);
    };
    window.copies=new Map();window.badReleases=0;window.copyCount=0;
    URL.createObjectURL=blob=>{
     const url=create(blob);
     if(blob.type==='video/mp4'){copies.set(url,document.getElementById('video'));copyCount++}
     return url;
    };
    URL.revokeObjectURL=url=>{
     if(copies.has(url)){
      const video=copies.get(url);
      if(!video||video.src===url)badReleases++;
      copies.delete(url);released.add(url);
     }else if(released.has(url))badReleases++;
     revoke(url);
    };
    window.liveMorphs=[];window.snapshotCalls=0;const animateElement=Element.prototype.animate;Element.prototype.animate=function(frames,options){const animation=animateElement.call(this,frames,options);if(frames[0]?.transformOrigin==='0 0')liveMorphs.push(this.className||this.tagName);if(this.closest('.app-brand')&&frames[0]?.transform){const m=/scale\(([^,]+),([^\)]+)\)/.exec(frames[0].transform);if(m&&Math.abs(Number(m[1])-Number(m[2]))>.0001)window.distortedBrand=true};return animation};
    window.pageMotions=[];const startTransition=document.startViewTransition.bind(document);document.startViewTransition=update=>{snapshotCalls++;const transition=startTransition(update);transition.ready.then(()=>pageMotions.push({root:getComputedStyle(document.documentElement).viewTransitionName,title:!!document.querySelector('[style*="rv-route"]'),background:getComputedStyle(document.documentElement,'::view-transition').backgroundColor,morph:document.getAnimations().some(a=>a.effect?.pseudoElement==='::view-transition-group(rv-route)')}),()=>{});return transition};
    // A resumed library can schedule its own chip fitting and card batches. Follow replay frames
    // through the native scheduler so disposal can still be observed through the scope's cancellation.
    window.pendingReplayFrames=new Set();window.replayFramesScheduled=0;
    const request=requestAnimationFrame,cancel=cancelAnimationFrame;
    window.requestAnimationFrame=callback=>{
     const replay=/\/assets\/page-replay\.js\b/.test(new Error().stack);
     const id=request(time=>{pendingReplayFrames.delete(id);callback(time)});
     if(replay){pendingReplayFrames.add(id);replayFramesScheduled++}
     return id;
    };
    window.cancelAnimationFrame=id=>{pendingReplayFrames.delete(id);cancel(id)};
   });
   await page.goto(base);await page.locator('.log-row .replay').first().waitFor();
   const libraryLength=await page.evaluate(()=>history.length);
   if(width===1440){
    // A failed cold fragment can be retried. A newer click can win while that retry is still waiting.
    const first=page.locator('.log-row .replay').first(),fragment=base+'view/'+ids[0]+'/?fragment=1';let releaseFragment;
    await page.route(fragment,r=>r.fulfill({status:503,body:'unavailable'}));
    await first.click();const retry=page.getByRole('button',{name:'다시 시도',exact:true});await retry.waitFor();
    assert.equal(page.url(),base,'failed navigation keeps the old URL');assert(await first.isVisible(),'failed navigation keeps the old screen');
    await page.unroute(fragment);
    await page.route(fragment,async r=>{await new Promise(resolve=>{releaseFragment=resolve;requests.emit('fragment-held')});await r.continue().catch(()=>{})});
    const fragmentReady=once(requests,'fragment-held',{signal:AbortSignal.timeout(5000)});
    await retry.click();await fragmentReady;assert(await first.isVisible(),'current screen stays visible while retrying');
    await page.locator('.log-row .replay').nth(1).click();await page.waitForURL(base+'view/'+ids[1]+'/');releaseFragment();
    await page.waitForFunction(()=>document.getElementById('route').textContent==='second');
    await page.unroute(fragment);await page.locator('.back').click();await page.waitForURL(base);await first.waitFor();
   }
   const checkSweep=async()=>{
    const badge=page.locator('.state-processing');
    assert(await badge.evaluate(e=>getComputedStyle(e).backgroundImage.includes('linear-gradient')),'processing sweep has a visible gradient in the real shell');
    // The page glow (html::before) must not be hidden by the shell's solid pre-load body background.
    assert.deepEqual(await page.evaluate(()=>({body:getComputedStyle(document.body).backgroundColor,image:getComputedStyle(document.body).backgroundImage,glow:getComputedStyle(document.documentElement,'::before').backgroundImage.includes('gradient')})),{body:'rgba(0, 0, 0, 0)',image:'none',glow:true},'the page glow shows through the body in the real shell');
    assert.equal(await badge.evaluate(e=>getComputedStyle(e).backgroundSize),'220% 100%');
    assert.equal(await badge.evaluate(e=>getComputedStyle(e).backgroundRepeat),'no-repeat','one beam per cycle');
    await badge.evaluate(e=>{window.badgeBefore=e;window.sweepBefore=e.getAnimations().find(a=>a.animationName==='rv-sweep');window.sweepTime=sweepBefore.currentTime});
    await page.waitForFunction(()=>sweepBefore.currentTime>sweepTime);listVersion++;await page.locator('#refresh').click();
    await page.waitForFunction(()=>!document.getElementById('refresh').classList.contains('is-loading'));
    assert(await badge.evaluate(e=>e===badgeBefore&&e.getAnimations().includes(sweepBefore)&&sweepBefore.currentTime>sweepTime),'visible sweep advances across metadata and stage updates');
   };
   await checkSweep();
   assert(await page.evaluate(()=>document.activeElement.tagName!=='H1'),'first entry does not focus the brand');
   await page.evaluate(()=>{window.documentToken={};window.originalToken=documentToken;window.originalRoot=document.querySelector('.library-page');window.originalBrand=document.querySelector('.app-brand')});
   let listScroll;
   if(width===1440){
    await page.locator('#logSearch').fill('00000395');
    await page.locator('[data-filter="filter:pinned"]').click();await page.locator('[data-filter="tag:tag:야간"]').click();
    listScroll=await page.evaluate(()=>{
     window.originalDrive=document.querySelector('.log-row .replay').closest('.log-route');
     scrollTo({top:250,behavior:'instant'});return scrollY;
    });
    assert(listScroll>0,'the fixture has room to scroll with the filters applied');
   }
   await page.evaluate(()=>{window.preparedHidden=false;new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes)if(node.nodeType===1&&node.classList.contains('replay-page')&&node.hidden)preparedHidden=true}).observe(document.getElementById('pageHost'),{childList:true})});
   const readsBeforeReplay=listReads;
   const firstReplay=page.locator('.log-row .replay').first();
   if(width===1440)await firstReplay.evaluate(link=>link.click());else await firstReplay.click();
   await page.waitForURL(base+'view/'+ids[0]+'/');
   assert.equal(listReads,readsBeforeReplay,'replay reuses the fresh library snapshot');
   await page.waitForFunction(()=>!document.getElementById('play').disabled);
   assert(videoRequests.length&&videoRequests.every(p=>p.startsWith(prefix+'/api/logs/')),'video requests retain the ingress prefix: '+videoRequests.join(', '));
   assert.deepEqual(await page.evaluate(()=>liveMorphs),[],'library to replay does not morph');
   assert(await page.evaluate(()=>preparedHidden),'next page stays hidden during asynchronous preparation');
   assert.equal(await page.evaluate(()=>snapshotCalls),0,'navigation never invokes the snapshot compositor');
   assert(await page.evaluate(()=>!liveMorphs.includes('app-brand')&&!window.distortedBrand),'brand contents morph without stretching the flex container');
   assert(await page.evaluate(()=>pageMotions.every(a=>a.root==='none'&&a.background==='rgba(0, 0, 0, 0)')),'morphing excludes the full-page snapshot and opaque overlay');
   await page.waitForFunction(()=>!document.documentElement.classList.contains('rv-navigation-transition'));
   assert(await page.evaluate(()=>documentToken===originalToken),'document persists');
   // The replay page has its own app bar instead of the brand header; nothing keeps focus.
   assert(await page.evaluate(()=>originalRoot.hidden&&!originalRoot.isConnected&&!document.querySelector('.library-page')&&document.activeElement===document.body),'the retained library is hidden and leaves focus on the replay page');
   // Opened from the list the page is prepared hidden: the stacked video must still take the room it has (it used to keep
   // the 320px fallback height).
   const stackedVideo=await page.evaluate(()=>{const page=document.querySelector('.replay-page'),panel=document.querySelector('.camera-panel'),style=getComputedStyle(panel),wrap=document.getElementById('videoStage').getBoundingClientRect();
    const room=panel.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight),ratio=parseFloat(getComputedStyle(page).getPropertyValue('--video-ar'))||1.594;
    const tall=(innerHeight-document.querySelector('.app-bar').offsetHeight-document.querySelector('.playback').offsetHeight-60)*ratio;
    return {compact:page.classList.contains('compact-media'),width:wrap.width,expected:Math.max(160,Math.min(room,tall))}});
   if(stackedVideo.compact)assert(Math.abs(stackedVideo.width-stackedVideo.expected)<2,`stacked video takes its room after list entry at ${width}: ${JSON.stringify(stackedVideo)}`);
   assert.equal(await page.locator('#navigationStatus').textContent(),'','successful navigation has no top loading notice');
   // Use real DOM events inside the SPA: its document/window are proxies, unlike direct index.html tests.
   for(const [id,columns] of [['radarRows',6],['rawRows',7]]){
    await page.locator('#'+id).evaluate(e=>e.closest('details').open=true);
    await page.waitForFunction(([id,columns])=>document.getElementById(id).rows[0]?.cells[0]?.colSpan===columns,[id,columns]);
    assert(await page.locator('#'+id).evaluate(e=>{const row=e.rows[0],seek=document.getElementById('seek');seek.value='.3';seek.dispatchEvent(new Event('input',{bubbles:true}));return e.rows[0]===row}),'shell reuses open table rows');
    await page.locator('#'+id).evaluate(e=>e.closest('details').open=false);
   }
   if(width===1440){
    // Shortcuts in the real shell with nothing focused (focus on body, outside the page root): Space plays and pauses
    // without scrolling, F opens full screen. The page's document is a proxy, so its handler must listen on the window.
    await page.evaluate(()=>{document.activeElement?.blur();scrollTo(0,0)});const scrolled=await page.evaluate(()=>scrollY);
    await page.keyboard.press('Space');await page.waitForFunction(()=>!document.getElementById('video').paused);
    assert.equal(await page.evaluate(()=>scrollY),scrolled,'Space does not scroll the page');
    await page.keyboard.press('Space');await page.waitForFunction(()=>document.getElementById('video').paused);
    await page.keyboard.press('f');await page.waitForFunction(()=>document.fullscreenElement);
    await page.evaluate(()=>document.exitFullscreen());await page.waitForFunction(()=>!document.fullscreenElement);
    await page.evaluate(()=>{window.shellDraws={map:0,overlay:0};window.shellClear=CanvasRenderingContext2D.prototype.clearRect;CanvasRenderingContext2D.prototype.clearRect=function(...args){if(this.canvas.id==='road')shellDraws.map++;if(this.canvas.id==='videoOverlay')shellDraws.overlay++;return shellClear.apply(this,args)}});
    await page.locator('#fullscreenButton').click();await page.waitForFunction(()=>document.fullscreenElement);
    const drawn=await page.evaluate(()=>{shellDraws.map=0;shellDraws.overlay=0;document.getElementById('next').click();return {...shellDraws}});
    assert.equal(drawn.map,0,'shell fullscreen skips map');assert(drawn.overlay>0,'shell fullscreen keeps overlay updates');
    await page.evaluate(()=>document.exitFullscreen());await page.waitForFunction(()=>shellDraws.map>0);
    await page.evaluate(()=>{CanvasRenderingContext2D.prototype.clearRect=shellClear});
   }
   await page.evaluate(()=>scrollTo(0,0));
   await page.locator('#play').click();await page.waitForFunction(()=>document.getElementById('video').currentTime>.1);
   await page.evaluate(()=>window.departedVideo=document.getElementById('video'));
   await page.emulateMedia({reducedMotion:'reduce'});await page.evaluate(()=>pageMotions=[]);
   const warmedFragments=replayFragments.length,segmentRevalidations=listNotModified;
   await page.evaluate(()=>{globalThis.__rvLogListCache.checked-=3000});
   await page.locator('#previousLog').evaluate(button=>button.click());await page.waitForURL(base+'view/'+ids[1]+'/');
   await page.waitForFunction(()=>document.getElementById('route').textContent==='second'&&!document.getElementById('play').disabled);
   assert.equal(listNotModified,segmentRevalidations+1,'replay revalidates an older list without re-downloading it');
   assert.equal(replayFragments.length,warmedFragments,'the next segment reuses the replay fragment');
   assert(videoRequests.some(p=>p===`${prefix}/api/logs/${ids[1]}/video`),'the cached fragment mounts with the new ID and ingress prefix');
   assert.equal(await page.evaluate(()=>history.length),libraryLength+1,'segment changes replace the current replay entry');
   assert.equal(await page.evaluate(()=>pageMotions.length),0,'reduced motion disables page effects');await page.emulateMedia({reducedMotion:'no-preference'});
   assert(await page.evaluate(()=>departedVideo.paused&&!departedVideo.hasAttribute('src')),'departed video is released');
   await page.evaluate(()=>liveMorphs=[]);
   if(width===1440){
    const before=[listReads,progressReads];await page.waitForTimeout(3200);
    assert.deepEqual([listReads,progressReads],before,'the parked library stops both list and progress polling');
   }
   const revalidated=listNotModified;
   const resumed=page.waitForResponse(r=>r.url()===base+'api/logs?view=summary'&&r.status()===304);
   const listHeld=width===1440?once(requests,'list-held',{signal:AbortSignal.timeout(5000)}):null;
   holdList=!!listHeld;
   await page.goBack();await page.waitForURL(base);await page.locator('.log-row .replay').first().waitFor();
   assert(await page.evaluate(()=>document.querySelector('.library-page')===originalRoot&&document.querySelector('.app-brand')===originalBrand),'back reuses the same library DOM');
   if(listHeld){
    await listHeld;
    try{
     assert.equal(await page.locator('#logSearch').inputValue(),'00000395');
     assert.equal(await page.locator('[data-filter="filter:pinned"]').getAttribute('aria-pressed'),'true');
     assert.equal(await page.locator('[data-filter="tag:tag:야간"]').getAttribute('aria-pressed'),'true');
     assert(await page.evaluate(()=>document.querySelector('.log-row .replay').closest('.log-route')===originalDrive&&originalDrive.open),'the open drive card is visible before the refresh returns');
     assert.deepEqual(await page.evaluate(()=>[history.state.rvScroll,scrollY]),[listScroll,listScroll],'the old scroll offset is visible before the refresh returns');
    }finally{holdList=false;releaseList()}
   }
   await resumed;
   assert.equal(listValidators.at(-1),`"list-${listVersion}"`,'the resumed library sends the shared ETag');
   assert(listNotModified>revalidated,'the resumed library revalidates the preserved list');
   const search=page.locator('#logSearch');
   if(width===1440){
    assert.equal(await page.evaluate(()=>scrollY),listScroll);
    assert(await page.evaluate(()=>originalDrive.open&&originalDrive.isConnected&&document.getElementById('logSearch').value==='00000395'&&
     ['filter:pinned','tag:tag:야간'].every(filter=>document.querySelector(`[data-filter="${filter}"]`).getAttribute('aria-pressed')==='true')));
    // Test focus in a separate round trip. ripple.js releases links in a microtask but keeps search focus.
    await search.evaluate(input=>input.focus({preventScroll:true}));
    await page.goForward();await page.waitForURL(base+'view/'+ids[1]+'/');
    await page.locator('#play:enabled').waitFor();
    await page.goBack();await page.waitForURL(base);await search.waitFor();
    assert(await search.evaluate(input=>document.activeElement===input),'browser back restores search focus');
    assert.equal(await page.evaluate(()=>scrollY),listScroll,'restoring focus does not move the list');
    await page.locator('[data-filter="filter:all"]').click();await search.clear();
    await search.evaluate(input=>input.focus({preventScroll:true}));
   }
   await page.goForward();await page.waitForURL(base+'view/'+ids[1]+'/');await page.waitForFunction(()=>document.getElementById('route')?.textContent==='second');
   if(width<1200)await page.locator('.app-bar .back').tap();else await page.locator('.app-bar .back').click();
   await page.waitForURL(base);await page.locator('.log-row .replay').first().waitFor();
   assert(await page.evaluate(()=>document.querySelector('.library-page')===originalRoot&&document.querySelector('.app-brand')===originalBrand),'app-bar back also resumes the retained list');
   if(width===1440){
    assert(await search.evaluate(input=>document.activeElement===input),'app back restores search focus');
    await page.locator('#bulkOpen').click();await page.locator('.segment-select input').first().check();
   }
   assert.equal(await page.evaluate(()=>history.length),libraryLength+1,'the app-bar back does not push a second library entry');
   await page.goForward();await page.waitForURL(base+'view/'+ids[1]+'/');await page.locator('.back').click();await page.waitForURL(base);
   if(width===1440){
    // Selection mode hides replay actions until the selection bar closes.
    assert(await page.locator('.segment-select input').first().isChecked());
    await page.locator('#bulkClose').click();
   }
   await firstReplay.waitFor();
   await page.waitForFunction(()=>!document.documentElement.classList.contains('rv-navigation-transition'));
   assert.deepEqual(await page.evaluate(()=>liveMorphs),[],'returning to the library does not morph');
   assert(await page.evaluate(()=>replayFramesScheduled>0),'the instrumentation observed replay frames');
   await page.waitForFunction(()=>pendingReplayFrames.size===0);
   assert.equal(await page.evaluate(()=>pendingReplayFrames.size),0,'departed replay RAF loop is cancelled');
   await checkSweep();
   const before=listReads;await page.waitForTimeout(3200);assert(listReads-before<=2,'only the current library poller survives');
   await page.waitForFunction(()=>!document.documentElement.classList.contains('rv-navigation-transition'));
   await page.evaluate(()=>{window.savedTransition=document.startViewTransition;document.startViewTransition=undefined});
   await page.locator('.log-row .replay').first().click();await page.waitForURL(base+'view/'+ids[0]+'/');
   await page.locator('.back').click();await page.waitForURL(base);await page.locator('.log-row .replay').first().waitFor();
   assert(await page.evaluate(()=>!document.documentElement.classList.contains('rv-navigation-transition')),'unsupported browsers navigate without a transition');
   await page.evaluate(()=>document.startViewTransition=savedTransition);
   // Late replay data must not replace the title that is already moving.
   const dataReady=once(requests,'data-held',{signal:AbortSignal.timeout(5000)});
   delayData=true;releaseData=null;await page.locator('.log-row .replay').first().click();await page.waitForURL(base+'view/'+ids[0]+'/');
   await page.evaluate(()=>window.movingTitle=document.getElementById('route'));
   await dataReady;assert(releaseData,'data request is pending');delayData=false;releaseData();
   await page.waitForFunction(()=>document.getElementById('route').textContent==='first');
   assert(await page.evaluate(()=>movingTitle===document.getElementById('route')),'late data preserves the animated title node');
   await page.locator('.back').click();await page.waitForURL(base);await page.locator('.log-row .replay').first().waitFor();
   // A slow abandoned replay request must not overwrite the next screen or keep its RAF alive.
   const abandonedReady=once(requests,'data-held',{signal:AbortSignal.timeout(5000)});
   delayData=true;await page.locator('.log-row .replay').first().click();await page.waitForURL(base+'view/'+ids[0]+'/');
   await abandonedReady;await page.waitForFunction(()=>document.querySelector('.back'));
   await page.locator('.back').click();await page.waitForURL(base);delayData=false;
   const abandonedFinished=once(requests,'data-finished',{signal:AbortSignal.timeout(5000)});releaseData();await abandonedFinished;
   await page.locator('.log-row .replay').first().waitFor();
   assert.equal(await page.locator('#play').count(),0);assert.equal(await page.locator('.rv-choice-dialog').count(),1,'dialogs do not accumulate');
   const replayURL=base+'view/'+ids[0]+'/';
   if(width===390){
    // Build a stack with a replay on either side of the library using ordinary shell links.
    await page.goForward();await page.waitForURL(replayURL);
    await page.locator('.replay-page').evaluate((root,base)=>{const link=document.createElement('a');link.href=base;root.append(link);link.click()},base);
    await page.waitForURL(base);await page.locator('.log-row .replay').first().click();await page.waitForURL(replayURL);
    await page.goBack();await page.waitForURL(base);
   }
   // Internal navigation must not abort an active upload or strand its server reservation.
   let uploadRequest,releaseUpload;
   await page.route('**/api/uploads',async r=>{uploadRequest=r;await new Promise(resolve=>{releaseUpload=resolve;requests.emit('upload-held')});await r.fulfill({status:400,json:{error:'Test upload cancelled'}})});
   await page.locator('#files').setInputFiles({name:'00000395--0d0eda17c5--9--rlog.zst',mimeType:'application/octet-stream',buffer:Buffer.from('fixture')});
   const uploadReady=once(requests,'upload-held',{signal:AbortSignal.timeout(5000)});
   // The upload starts in the 업로드 tab and keeps running while the 로그 tab is shown (in-page tabs, not navigation).
   await page.locator('#tab-upload').click();await page.locator('#upload').click();await uploadReady;await page.waitForFunction(()=>document.getElementById('upload').disabled);
   await page.locator('#tab-logs').click();assert(await page.locator('#uploadPill').isVisible(),'the app bar shows the running upload');
   await page.locator('.log-row .replay').first().click();await page.waitForFunction(()=>document.getElementById('navigationStatus').textContent.includes('업로드 또는 정리'));
   assert.equal(page.url(),base+'#logs','still on the library (tab in the hash)');assert(await page.locator('#upload').isDisabled());
   const libraryURL=base+'#logs',beforeTraversal=await page.evaluate(()=>history.length);
   if(width===390){
    await page.evaluate(()=>{window.traversed=[];addEventListener('popstate',()=>traversed.push(location.href),true)});
    for(const direction of ['back','forward']){
     await page.evaluate(direction=>{traversed.length=0;history[direction]()},direction);
     await page.waitForFunction(([attempt,restored])=>traversed.includes(attempt)&&location.href===restored,[replayURL,libraryURL],{timeout:8000}).catch(async error=>{
      const state=await page.evaluate(()=>({url:location.href,traversed,state:history.state,notice:document.getElementById('navigationStatus').textContent}));
      error.message+=` (${direction}: ${JSON.stringify(state)})`;throw error;
     });
     assert(await page.locator('#upload').isDisabled(),'the blocked traversal leaves the upload running');
     assert.equal(await page.evaluate(()=>history.length),beforeTraversal,'recovery keeps the same history entries');
    }
   }
   assert(uploadRequest,'upload request is still active');releaseUpload();
   await page.waitForFunction(()=>!document.getElementById('upload').disabled);
   await page.unroute('**/api/uploads');
   if(width===390){
    // A genuine mount error on Forward returns to the library. Retry traverses the original entry.
    await page.evaluate(()=>{window.failReplayMount=true;history.forward()});
    const retry=page.getByRole('button',{name:'다시 시도',exact:true});await retry.waitFor();
    await page.waitForURL(libraryURL);
    assert.match(await page.locator('#navigationStatus').textContent(),/fixture replay mount failed/);
    assert(await page.locator('.log-row .replay').first().isVisible());
    await page.evaluate(()=>failReplayMount=false);await retry.tap();await page.waitForURL(replayURL);
    assert.equal(await page.evaluate(()=>history.length),beforeTraversal,'retry reaches the old entry without pushing');
    await page.goBack();await page.waitForURL(libraryURL);
    await page.goBack();await page.waitForURL(replayURL);
   }
   assert.equal(await page.evaluate(()=>snapshotCalls),0,'all routes avoid snapshots');
   assert.equal(documents.length,1,'all internal navigation stays in one document');assert.deepEqual(errors,[]);
   if(width===390){
    await page.goto(base);
    const results=[];
    for(let i=0;i<6;i++){
     await page.locator('.log-row .replay').first().click();
     await page.waitForFunction(()=>document.getElementById('video')?.src.startsWith('blob:'));
     await page.evaluate(()=>{window.oldCopy=document.getElementById('video').src});
     await page.locator('#play').click();await page.waitForFunction(()=>document.getElementById('video').currentTime>0);
     if(i%2)await page.goBack();else await page.locator('.back').click();
     await page.waitForURL(base);await page.locator('.log-row .replay').first().waitFor();
     results.push(await page.evaluate(async()=>[copies.size,await fetch(oldCopy).then(()=>true,()=>false),badReleases,copyCount]));
    }
    assert.deepEqual(results,Array.from({length:6},(_,i)=>[0,false,0,i+1]),'disposed copies '+JSON.stringify(results));
    holdCopy=true;
    const held=once(requests,'copy-held',{signal:AbortSignal.timeout(8000)});
    await page.locator('.log-row .replay').first().click();await held;
    const aborts=await page.evaluate(()=>copyAborts);
    await page.goBack();await page.waitForURL(base);
    await page.waitForFunction(n=>copyAborts>n,aborts);
    const finished=once(requests,'copy-released',{signal:AbortSignal.timeout(5000)});
    holdCopy=false;releaseCopy();await finished;
    await page.locator('.log-row .replay').nth(1).click();
    await page.waitForFunction(()=>document.getElementById('video')?.src.startsWith('blob:'));
    assert.equal(await page.evaluate(()=>copyCount),7,'no late URL after abort');
    for(const automatic of [false,true]){
     await page.evaluate(()=>{window.oldCopy=document.getElementById('video').src});
     if(automatic){
      await page.locator('#autoNext').evaluate(e=>e.click());
      await page.locator('#play').click();
     }else await page.locator('#nextLog:enabled').evaluate(e=>e.click());
     await page.waitForURL(base+'view/'+ids[automatic?1:0]+'/');
     await page.waitForFunction(()=>document.getElementById('play')?.disabled===false);
     if(!automatic)await page.locator('#play').click();
     await page.waitForFunction(()=>document.getElementById('video').currentTime>0);
     assert(await page.evaluate(()=>!copies.has(oldCopy)&&badReleases===0&&copies.size<=1));
     await page.locator('.back').click();await page.waitForURL(base);
     assert.equal(await page.evaluate(()=>copies.size),0);
     if(!automatic){
      await page.locator('.log-row .replay').first().click();
      await page.waitForFunction(()=>document.getElementById('video')?.src.startsWith('blob:'));
     }
    }
    console.log('6 exits, manual and automatic transitions: 0 retained, 0 bad releases, held request aborted');
   }
   // Direct replay entry and refresh still load a working shell.
   const outside=base+'outside-nav-test';await page.route(outside,r=>r.fulfill({contentType:'text/html',body:'<title>Outside Road Viewer</title>'}));
   await page.goto(outside);await page.goto(base+'view/'+ids[1]+'/');await page.waitForFunction(()=>document.getElementById('play')&&!document.getElementById('play').disabled);
   await page.reload();await page.waitForFunction(()=>document.getElementById('play')&&!document.getElementById('play').disabled);
   if(width===1440){
    // PageUp moves to the other segment, and Space plays there at once (the shell used to focus the new title, which took Space as page scroll).
    await page.evaluate(()=>{document.activeElement?.blur();scrollTo(0,0)});
    await page.keyboard.press('PageUp');await page.waitForURL(base+'view/'+ids[0]+'/');
    await page.waitForFunction(()=>document.getElementById('play')&&!document.getElementById('play').disabled&&document.activeElement===document.body);
    const top=await page.evaluate(()=>scrollY);
    await page.keyboard.press('Space');await page.waitForFunction(()=>!document.getElementById('video').paused);
    assert.equal(await page.evaluate(()=>scrollY),top,'Space after PageUp plays without scrolling');
    await page.keyboard.press('Space');await page.waitForFunction(()=>document.getElementById('video').paused);
   }
   if(width===390){
    // A quarter-turned full screen (orientation lock refused) left by moving to another segment: the next page is upright,
    // its dialogs are not turned and touches on its seek bar map along the bar's real width.
    await page.evaluate(()=>{screen.orientation.lock=()=>Promise.reject(new DOMException('refused','NotSupportedError'))});
    await page.evaluate(()=>document.getElementById('fullscreenButton').click());
    await page.waitForFunction(()=>document.documentElement.classList.contains('stage-turned'));
    await page.locator('#nextLog').evaluate(button=>button.click());await page.waitForURL(base+'view/'+ids[0]+'/');
    await page.waitForFunction(()=>document.getElementById('play')&&!document.getElementById('play').disabled&&!document.fullscreenElement);await page.waitForTimeout(200);
    const upright=await page.evaluate(()=>{const d=document.createElement('dialog');document.body.append(d);d.showModal();const rotate=getComputedStyle(d).rotate;d.remove();
     return {root:document.documentElement.classList.contains('stage-turned'),turned:document.querySelector('.camera-panel').classList.contains('is-turned'),rotate}});
    assert.deepEqual(upright,{root:false,turned:false,rotate:'none'},'the next segment is not left turned');
    const seek=await page.locator('#seek').boundingBox();await page.touchscreen.tap(seek.x+seek.width*.75,seek.y+seek.height/2);await page.waitForTimeout(150);
    const fraction=await page.locator('#seek').evaluate(e=>(Number(e.value)-Number(e.min))/(Number(e.max)-Number(e.min)));
    assert(Math.abs(fraction-.75)<.06,'a touch at 3/4 of the seek bar seeks to 3/4 after leaving the turn: '+fraction);
   }
   const tabAssets=[];
   if(width===390){
    // Use the replay document's original head while navigating to the library under an ingress prefix.
    driveLogs[0].has_track=true;listVersion++;
    await page.route('**/api/tracks*',r=>r.fulfill({json:{routes:[{ids:[ids[0]],segments:[ids[0]],key:'first',points:[[0,37,127],[10,37.1,127.1]]}]}}));
    await page.route('**/assets/vendor/leaflet.js*',r=>r.fulfill({status:503,body:'fixture Leaflet failure'}));
    page.on('response',r=>{if(/\/assets\/(?:tab-|vendor\/)/.test(r.url()))tabAssets.push([r.url(),r.status()])});
   }
   const directLength=await page.evaluate(()=>history.length);
   await page.locator('.back').click();await page.waitForURL(base);await page.locator('.log-row .replay').first().waitFor();
   assert.equal(await page.evaluate(()=>history.length),directLength,'deep-link back replaces the direct replay entry');
   if(width===390){
    const documentCount=documents.length;
    await page.locator('#logView [data-view=map]').click();
    await page.locator('#logMap').waitFor();
    await page.getByText('지도를 불러오지 못했습니다.',{exact:true}).waitFor();
    await page.locator('#tab-storage').click();
    await page.locator('#archiveForm[data-loaded=true]').waitFor();
    await page.locator('#tab-devices').click();
    await page.locator('#deviceStatus').filter({hasText:'외부 API가 꺼져 있습니다'}).waitFor();
    await page.locator('[data-device-view=diagnostics]').click();
    await page.locator('[data-device-view=diagnostics][aria-pressed=true]').waitFor();
    assert.equal(documents.length,documentCount);
    for(const name of ['tab-maps.js','tab-storage-devices.js','tab-diagnostics.js'])
     assert(tabAssets.some(([url,status])=>url.startsWith(base+'assets/'+name+'?v=')&&status===200),name);
    assert(tabAssets.some(([url,status])=>url.startsWith(base+'assets/vendor/leaflet.js?v=')&&status===503));
    assert(tabAssets.every(([url,status])=>url.startsWith(base+'assets/')&&status!==404),JSON.stringify(tabAssets));
    assert.deepEqual(errors,[]);
   }
   await page.evaluate(length=>history.go(length-history.length-1),directLength);await page.waitForURL(outside);
   await context.close();
  }
  {
   // Ingress 401 recovery: auto-reload once, stop loop during cooldown with clear guidance, real reload on #errorRefresh,
   // and readable light-mode contrast over the dark video stage.
   const context=await browser.newContext({viewport:{width:1280,height:800},colorScheme:'light'});
   const page=await context.newPage(),errors=[],navRequests=[];
   const base=`http://127.0.0.1:${port}/api/hassio_ingress/test/`;
   let dataMode='401-once',dataCalls=0,topLoads=0;
   page.on('pageerror',e=>errors.push(e.message));
   page.on('request',r=>{if(r.isNavigationRequest())navRequests.push(r.url())});
   await page.route('**/api/logs**',async r=>{
    const p=new URL(r.request().url()).pathname;
    if(p.endsWith('/api/logs'))return r.fulfill({json:{logs:ids.map((id,i)=>({id,name:`00000395--0d0eda17c5 / 구간 ${i}`,status:'ready',uploaded:100-i,bytes:1,prepared_bytes:1})),max_upload_mb:512,storage_used_bytes:2,concurrency:1}});
    if(p.endsWith('/data')){
     dataCalls++;
     if(dataMode==='401-once'){dataMode='ok';return r.fulfill({status:401,body:'401: Unauthorized'})}
     if(dataMode==='401-always')return r.fulfill({status:401,body:'401: Unauthorized'});
     if(dataMode==='500-once'){dataMode='ok';return r.fulfill({status:500,body:'error'})}
     return r.fulfill({json:{route:'recovered',key:'nav',duration:2,warnings:[],video:null,frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[]}]}});
    }
    return r.continue();
   });
   await page.route('**/api/progress',r=>r.fulfill({json:{progress:{}}}));
   await page.goto(base+'view/'+ids[0]+'/');
   await page.waitForFunction(()=>document.getElementById('play')&&!document.getElementById('play').disabled);
   assert(navRequests.length>=2,'first 401 triggers a real document reload: '+navRequests.length);
   assert(await page.evaluate(()=>Number(sessionStorage.getItem('rv-ingress-reload-at'))>0),'401 reload timestamp is recorded for cooldown');
   // Within cooldown, another 401 must not auto-reload; it shows guidance with a manual reload button and readable light-mode contrast.
   dataMode='401-always';
   const reloadsBeforeCooldown=navRequests.length;
   await page.reload();
   await page.locator('#error').waitFor({state:'visible'});
   await page.waitForTimeout(400);
   assert.equal(navRequests.length,reloadsBeforeCooldown+1,'401 during cooldown does not trigger an automatic reload loop');
   assert.match(await page.locator('#errorText').textContent(),/Home Assistant 세션이 만료되었습니다/);
   assert.match(await page.locator('#navigationStatus').textContent(),/Home Assistant 세션이 만료되었습니다/);
   const contrast=await page.evaluate(()=>{
    const parse=c=>{const m=c.match(/[\d.]+/g).map(Number);return [m[0],m[1],m[2],m[3]??1]};
    const blend=([r,g,b,a],[br,bg,bb])=>[r*a+br*(1-a),g*a+bg*(1-a),b*a+bb*(1-a)];
    const lum=([r,g,b])=>[r,g,b].map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4}).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
    const ratio=(a,b)=>{const l1=lum(a),l2=lum(b);return (Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05)};
    const stage=parse(getComputedStyle(document.querySelector('.video-wrap')).backgroundColor);
    const errStyle=getComputedStyle(document.getElementById('error'));
    const btnStyle=getComputedStyle(document.getElementById('errorRefresh'));
    const errBg=blend(parse(errStyle.backgroundColor),stage);
    const btnBg=blend(parse(btnStyle.backgroundColor),errBg);
    return {text:ratio(parse(errStyle.color),errBg),button:ratio(parse(btnStyle.color),btnBg)};
   });
   assert(contrast.text>=4.5,'light-mode #error text contrast >= 4.5: '+JSON.stringify(contrast));
   assert(contrast.button>=4.5,'light-mode #errorRefresh button contrast >= 4.5: '+JSON.stringify(contrast));
   // Clicking #errorRefresh performs a real browser reload (not SPA navigate).
   dataMode='ok';
   const beforeManualReload=navRequests.length;
   await page.locator('#errorRefresh').click();
   await page.waitForFunction(()=>document.getElementById('play')&&!document.getElementById('play').disabled);
   assert(navRequests.length>beforeManualReload,'#errorRefresh triggers a real document reload');
   // Inside a same-origin host iframe (like HA Ingress), #errorRefresh reloads window.top.
   const hostUrl=base+'ha-host';
   await page.route(hostUrl,r=>{topLoads++;return r.fulfill({contentType:'text/html',body:`<!doctype html><iframe id="ingress" src="${base}view/${ids[0]}/" style="width:1280px;height:800px;border:0"></iframe>`})});
   dataMode='500-once';
   await page.goto(hostUrl);
   const frame=page.frameLocator('#ingress');
   await frame.locator('#errorRefresh').waitFor({state:'visible'});
   assert.equal(topLoads,1);
   await frame.locator('#errorRefresh').click();
   await page.waitForFunction(()=>document.getElementById('ingress')?.contentDocument?.getElementById('play')?.disabled===false);
   assert.equal(topLoads,2,'#errorRefresh inside an iframe reloads the top host document');
   assert.deepEqual(errors,[]);
   await context.close();
  }
  console.log('PASS: single-document mobile/tablet/desktop navigation, ingress prefix, history, direct replay, video disposal, stale requests and polling cleanup');
 }finally{await browser?.close();if(python.exitCode===null){python.kill();await once(python,'exit')}fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
