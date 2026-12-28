// Device upload banner above the log list: nothing at rest, progress and rate from api/progress, how an upload ends, and
// where the banner stands. The page's clock is driven by hand, so every rate and wait is exact.
const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {settleLayout,showTab,waitForSteadyLayout}=require('./browser-helpers.cjs');
const MIB=1024*1024,ROUTE='00000395--0d0eda17c5',LONG='2026-11-15--12-00-00';
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const logs=Array.from({length:6},(_,i)=>({id:'log'+i,name:`0000039${i}--0d0eda17c5--0`,files:{'rlog.zst':'rlog.zst'},status:'ready',uploaded:1790000000-i*7200,duration:60,bytes:10,prepared_bytes:20,video:true,tags:[],conversion_revision:3}));
  const file=(segment,kind,route=ROUTE)=>({route,segment,kind});
  const five=['fcamera.hevc','rlog.zst','qcamera.ts','ecamera.hevc','fcamera.hevc'].map(kind=>file(12,kind));
  const session=(extra={})=>({key:7,state:'receiving',started_ms:1,received_bytes:1240*MIB,total_bytes:2000*MIB,wire_bytes:1240*MIB,connections:5,files_done:9,files_total:16,segments_done:2,segments_total:4,current:five,...extra});
  const open=async({width=1440,height=900,scheme='dark',reducedMotion='no-preference'}={})=>{
   const context=await browser.newContext({viewport:{width,height},colorScheme:scheme,reducedMotion}),page=await context.newPage(),errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   const state={device:undefined,listed:false,used:1,reads:0,fail:false};
   await page.route('**/*',route=>{
    const p=new URL(route.request().url()).pathname;
    if(p==='/api/logs')return route.fulfill({json:{logs,concurrency:1,auto_convert:false,max_upload_mb:512,storage_used_bytes:state.used,...(state.listed?{uploads:{received_bytes:62,total_bytes:100}}:{})}});
    if(p==='/api/progress'){state.reads++;return state.fail?route.abort():route.fulfill({json:{progress:{},...(state.device?{device_uploads:{active:[],completed:[],...state.device}}:{})}})}
    if(p==='/api/settings/storage')return route.fulfill({json:{used_bytes:state.used,max_bytes:100,free_bytes:100,reserved_bytes:0,policy:'reject_new'}});
    if(p.startsWith('/api/'))return route.fulfill({status:404,json:{error:'not_found'}});
    const name=p==='/'?'library.html':p.replace('/assets/',''),path='roadviewer/app/web/'+name;
    if(!fs.existsSync(path))return route.abort();
    return route.fulfill({body:fs.readFileSync(path),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.svg')?'image/svg+xml':name.endsWith('.woff2')?'font/woff2':'application/octet-stream'});
   });
   await page.clock.install({time:1790000000000});
   await page.goto('https://rv.test/');await page.locator('.log-route').first().waitFor();
   await page.clock.pauseAt(1790000060000);
   const quiet=async()=>{for(let i=0;i<500;i++){if(await page.evaluate(()=>!progressRequest&&!refreshing))return;await new Promise(done=>setTimeout(done,5))}throw Error('requests did not end')};
   // One second at a time, each with its answers in, so a poll never finds the one before it still open.
   const tick=async(seconds=1,each)=>{for(let i=0;i<seconds;i++){each?.();await page.clock.runFor(1000);await quiet()}};
   const list=async on=>{state.listed=on;await page.evaluate(()=>refresh());await quiet()};
   // The dots between the parts are drawn by CSS and are not in this text.
   const text=async()=>(await page.locator('#uploadBanner').innerText()).replace(/\s+/g,' ').trim();
   const phase=()=>page.locator('#uploadBanner').evaluate(e=>e.hidden?'hidden':e.dataset.state);
   const said=()=>page.locator('#uploadBannerStatus').textContent();
   const hide=hidden=>page.evaluate(hidden=>{Object.defineProperty(document,'hidden',{configurable:true,value:hidden});document.dispatchEvent(new Event('visibilitychange'))},hidden);
   await quiet();
   return {context,page,state,tick,list,text,phase,said,hide,quiet,async close(){assert.deepEqual(errors,[]);await context.close()}};
  };

  { // Nothing at rest; then the whole life of an upload.
   const {page,state,tick,list,text,phase,said,close}=await open();
   const listTop=()=>page.locator('.log-filters').evaluate(e=>e.getBoundingClientRect().top);
   const rest=await listTop();state.reads=0;await tick(5);
   assert.equal(state.reads,0,'an idle page never asks for progress');
   assert.equal(await page.locator('#uploadBanner').evaluate(e=>e.getBoundingClientRect().height),0);
   const upload=session();state.device={active:[upload]};await list(true);
   assert(await page.locator('#uploadPill').isVisible(),'the header chip shows until the banner does');
   await tick();
   assert.equal(await phase(),'receiving');
   assert.equal(await text(),`기기 업로드 62% ${ROUTE}구간 12 · 전방 영상 외 4개 760.0 MB 남음연결 5`,'no rate before 1.5 s of samples');
   assert.equal(await page.locator('.ub-bar').getAttribute('aria-valuenow'),'62');
   assert.equal(await said(),'기기 업로드를 받는 중입니다.');
   await page.waitForFunction(()=>getComputedStyle(document.getElementById('uploadPill')).display==='none');
   const move=mib=>()=>{upload.wire_bytes+=mib*MIB;upload.received_bytes+=mib*MIB};
   await tick(3,move(35));
   assert.equal(await page.locator('.ub-rate').textContent(),'35.0 MB/s');
   assert((await text()).startsWith('기기 업로드 67% '),await text());
   await tick(10,move(10));assert.equal(await page.locator('.ub-rate').textContent(),'10.0 MB/s','the rate follows the last 8 s');
   // A counter that starts over is a new baseline, not a negative or huge rate.
   upload.wire_bytes=0;await tick();
   const dipped=parseFloat(await page.locator('.ub-rate').textContent());assert(dipped>0&&dipped<=10,String(dipped));
   await tick(8);assert.equal(await phase(),'receiving');
   await tick();assert.equal(await phase(),'stalled');assert.match(await text(),/전송 대기 중/);assert.equal(await said(),'기기 업로드가 전송 대기 중입니다.');
   await tick(2,move(5));assert.equal(await phase(),'receiving');
   upload.state='finishing';upload.received_bytes=upload.total_bytes;upload.connections=0;upload.current=[];await tick();
   assert.equal(await text(),'기기 업로드 100% 받은 파일 확인·등록 중');
   const done={key:7,bytes:512*MIB,elapsed_ms:41000,added:2,updated:0,duplicates:1};
   state.device={completed:[done]};await list(false);await tick();
   assert.equal(await text(),'업로드 완료 새 구간 2개 · 중복 1개 · 512.0 MB · 41초');
   assert.equal(await said(),'기기 업로드 완료 · 새 구간 2개 · 중복 1개 · 512.0 MB · 41초');
   await tick(4);assert.equal(await phase(),'completed');
   await tick(2);assert.equal(await phase(),'hidden');
   await page.waitForFunction(()=>document.getElementById('uploadBanner').getBoundingClientRect().height===0);
   await waitForSteadyLayout(page,'.log-filters');assert.equal(await listTop(),rest,'the list is back where it was');
   state.device=undefined;await tick(2);state.reads=0;await tick(5);assert.equal(state.reads,0,'polling ends with the upload');
   // A result this page never saw arrive is not news.
   state.device={completed:[{...done,key:99}]};await list(true);await tick(2);assert.equal(await phase(),'hidden');
   await close();
  }

  { // An upload that goes away, and one nobody watched end.
   const {state,tick,list,text,phase,said,hide,quiet,close}=await open();
   const upload=session();state.device={active:[upload]};await list(true);await tick(2);
   state.device=undefined;await list(false);await tick();
   assert.equal(await text(),'업로드가 멈췄습니다 62%까지 받음');
   const spoken=await said();assert.match(spoken,/멈췄습니다/);
   state.device={active:[upload]};await tick();assert.equal(await phase(),'receiving');assert.equal(await said(),spoken,'the same upload going on is not announced as a new one');
   state.device=undefined;await tick();assert.equal(await phase(),'interrupted');await tick(9);assert.equal(await phase(),'hidden');
   // M-1: the page looked away for longer than the server remembers a result.
   state.device={active:[upload]};await list(true);await tick(2);assert.equal(await phase(),'receiving');
   const before=await said();
   await hide(true);await tick(40);state.device=undefined;state.listed=false;await hide(false);await quiet();await tick();
   assert.equal(await phase(),'hidden','an end nobody saw is not called interrupted');assert.equal(await said(),before);
   // Within that time the result is still there and is told.
   state.device={active:[upload]};await list(true);await tick(2);
   await hide(true);await tick(15);state.device={completed:[{key:7,bytes:MIB,elapsed_ms:61000,added:1,updated:0,duplicates:0}]};await hide(false);await quiet();await tick();
   assert.equal(await text(),'업로드 완료 새 구간 1개 · 1.0 MB · 1분 1초');
   // A next upload takes the banner over from the result; time away counts neither as rate nor as a stall.
   const next=session({key:8});state.device={active:[next]};await list(true);await tick(3);assert.equal(await phase(),'receiving');
   await hide(true);await tick(12);next.wire_bytes+=500*MIB;await hide(false);await quiet();await tick();
   assert.equal(await phase(),'receiving');assert.equal(await text().then(t=>/MB\/s/.test(t)),false,'no rate across the gap');
   // Failed answers keep the last value, then clear it.
   await tick();state.fail=true;await tick(8);assert.equal(await phase(),'receiving');await tick(4);assert.equal(await phase(),'hidden');
   state.fail=false;await tick(3);assert.equal(await phase(),'receiving');
   await close();
  }

  { // Several uploads, other views, reduced motion.
   const {page,state,tick,list,text,phase,close}=await open({reducedMotion:'reduce'});
   state.device={active:[session({current:[file(3,'rlog.zst')],connections:1}),session({key:8,received_bytes:0,current:[file(1,'qcamera.ts',LONG)],connections:2})]};
   await list(true);await tick();
   assert.equal(await text(),'기기 업로드 2건 31% 주행 2개 · 파일 2개 2.7 GB 남음연결 3');
   assert.equal(await page.locator('#uploadBanner').evaluate(e=>getComputedStyle(e).transitionDuration),'0s');
   state.device={active:[session({current:[file(12,'rlog.zst'),file(14,'rlog.zst')]})]};await tick();assert.match(await text(),/구간 12–14 · 파일 2개/);
   state.device={active:[session({current:[]})]};await tick();assert.match(await text(),/구간 4개 중 2개 받음/);
   await showTab(page,'upload');assert(await page.locator('#uploadPill').isVisible(),'other tabs keep the header chip');
   await showTab(page,'logs');await page.locator('#uploadPill').waitFor({state:'hidden'});
   await page.evaluate(()=>{document.getElementById('list').hidden=true});
   assert(await page.locator('#uploadBanner').isHidden(),'the map view has no banner');await page.locator('#uploadPill').waitFor({state:'visible'});
   await page.evaluate(()=>{document.getElementById('list').hidden=false;document.body.classList.add('uploading')});
   assert(await page.locator('#uploadBanner').isHidden(),"this page's own upload shows in the chip");
   assert.equal(await phase(),'receiving');
   await close();
  }

  for(const scheme of ['dark','light'])for(const [width,height,limit] of [[390,844,60],[820,960,40],[1440,900,40]]){
   const {page,state,tick,list,close}=await open({width,height,scheme}),at=`${width} ${scheme}`;
   const upload=session({current:five.map(f=>({...f,route:LONG,segment:999999}))});state.device={active:[upload]};state.used=95;await list(true);
   await tick(4,()=>{upload.wire_bytes+=112.4*MIB});
   await page.evaluate(()=>{document.getElementById('dataRefreshStatus').textContent='데이터 갱신 완료 · 성공 12개 · 실패 1개';document.getElementById('dataRefresh').hidden=false});
   await page.clock.resume();await settleLayout(page,'#panel-logs');await waitForSteadyLayout(page,'#uploadBanner,.log-route');
   const m=await page.evaluate(()=>{
    const box=s=>{const e=document.querySelector(s),r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,height:r.height,cut:e.scrollWidth>e.clientWidth+1}};
    return {rows:['#storageWarning','#uploadBanner','#dataRefresh','.log-filters','.log-route'].map(box),title:box('.ub-title'),rate:box('.ub-rate'),left:box('.ub-left'),what:box('.ub-what'),tabs:box('.lib-tabs'),overflow:document.documentElement.scrollWidth-innerWidth};
   });
   assert(m.rows[1].height>0&&m.rows[1].height<=limit,`${at}: height ${m.rows[1].height}`);
   assert(m.overflow<=0,`${at}: overflow ${m.overflow}`);
   const rows=m.rows.filter(row=>row.height);assert.equal(rows.length,width<720?5:4,at);
   for(let i=1;i<rows.length;i++)assert(rows[i].top>=rows[i-1].bottom,`${at}: row ${i} overlaps the one above`);
   for(const name of ['title','rate','left'])assert(!m[name].cut&&m[name].right<=m.rows[1].right,`${at}: ${name} is whole`);
   const beside=width<720?[[m.title,m.rate],[m.what,m.left]]:[[m.title,m.what],[m.what,m.rate],[m.rate,m.left]];
   for(const [a,b] of beside)assert(a.right<=b.left,`${at}: texts overlap`);
   if(width<720)assert(m.rows[4].top+44<=m.tabs.top,`${at}: the first card starts at ${m.rows[4].top}, under the tab bar at ${m.tabs.top}`);
   if(process.env.RV_BANNER_SHOTS)await page.screenshot({path:`${process.env.RV_BANNER_SHOTS}/${width}-${scheme}.png`});
   await close();
  }
  console.log('upload banner OK');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
