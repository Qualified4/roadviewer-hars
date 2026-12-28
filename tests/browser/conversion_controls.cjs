const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {showTab}=require('./browser-helpers.cjs');

async function checkDriveConversion(browser){
 const context=await browser.newContext({viewport:{width:320,height:844},reducedMotion:'reduce'}),page=await context.newPage();
 const drive='00000474--a1b2c3d4e5',other='00000474--b2c3d4e5f6';
 const log=(route,id,segment,status,extra={})=>({id,name:`${route}--${segment}`,status,bytes:10,prepared_bytes:0,uploaded:1700000000,...extra});
 const logs=[
  ...Array.from({length:26},(_,i)=>log(drive,'drive'+i,i,['ready','queued','processing','error'][i]||'unconverted',{pinned:i===3})),
  log(other,'other0',0,'unconverted'),log(other,'other1',1,'unconverted')
 ];
 const calls=[],errors=[];page.on('pageerror',e=>errors.push(e.message));
 let releaseFirst;
 const firstRequest=new Promise(resolve=>{releaseFirst=resolve});
 try{
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url()),p=url.pathname;
   if(url.origin!=='https://rv.test')return route.abort();
   if(p==='/api/logs')return route.fulfill({json:{logs,concurrency:1,auto_convert:false,max_upload_mb:512}});
   const match=/^\/api\/logs\/([^/]+)\/convert$/.exec(p);
   if(match){
    assert.equal(request.method(),'POST');assert.equal(request.headers()['x-roadviewer-request'],'1');
    const id=match[1];calls.push(id);
    if(id==='drive3'){await firstRequest;return route.fulfill({status:409,json:{message:'원본 로그가 없습니다.'}})}
    logs.find(log=>log.id===id).status='queued';return route.fulfill({json:{status:'queued'}});
   }
   if(p==='/api/progress')return route.fulfill({json:{progress:{}}});
   if(p.startsWith('/api/'))return route.fulfill({status:404,json:{error:'not_found'}});
   const name=p==='/'?'library.html':p.replace('/assets/',''),file='roadviewer/app/web/'+name;
   if(!fs.existsSync(file))return route.abort();
   return route.fulfill({path:file});
  });
  await page.goto('https://rv.test/');
  const card=page.locator(`.log-route[data-route="${drive}"]`),header=card.locator(':scope>summary');
  const convert=header.getByRole('button',{name:'변환',exact:true});
  await header.getByRole('link',{name:'재생',exact:true}).waitFor();
  assert.equal(await header.getByRole('link',{name:'재생',exact:true}).getAttribute('href'),'view/drive0/');
  assert.equal(await header.locator('.route-more').count(),1,'some segments are collapsed into +');
  const pinned=page.locator('#logChips [data-filter="filter:pinned"]');
  await pinned.click();assert.equal(await header.locator('.log-route-count').textContent(),'1 / 26개 구간');
  assert(await header.evaluate(e=>[...e.querySelectorAll('.log-route-actions .actions>*')].every(button=>button.getBoundingClientRect().right<=e.getBoundingClientRect().right)));
  const first=page.waitForRequest(r=>r.url().endsWith('/drive3/convert'));
  await convert.click();await first;
  await page.evaluate(()=>refresh()); // Even a refreshed header must keep the in-flight action disabled.
  assert(await convert.isDisabled());await convert.evaluate(button=>button.click());
  releaseFirst();
  await page.locator('#error').getByText('전체 구간 변환 요청 1개 실패 · 원본 로그가 없습니다.').waitFor();
  assert.deepEqual(calls,logs.slice(3,26).map(log=>log.id),'all eligible segments, including filtered ones, are requested once');
  assert.equal(await card.getAttribute('open'),null);
  await page.waitForFunction(()=>document.querySelector('.log-route [role="img"]').getAttribute('aria-label').includes('대기 중 23'));
  assert(await convert.isEnabled(),'the failed segment can be retried');

  await pinned.click();
  const otherCard=page.locator(`.log-route[data-route="${other}"]`);
  await otherCard.getByRole('button',{name:'구간 펼치기'}).click();
  const row=otherCard.locator('.log-row[data-id="other0"]');
  await row.getByRole('button',{name:'변환',exact:true}).click();
  await row.getByRole('button',{name:'대기 중',exact:true}).waitFor();
  assert.deepEqual(calls.slice(23),['other0'],'the expanded row requests only its own segment');
  assert(await otherCard.locator('.log-row[data-id="other1"]').getByRole('button',{name:'변환',exact:true}).isEnabled());
  assert.deepEqual(errors,[]);
 }finally{releaseFirst();await context.close()}
}

// Mutations must win over a list read already in flight, even when the next read fails.
async function checkRemovalRefresh(browser){
 const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve}};
 for(const scenario of ['stale','failed']){
  const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'}),page=await context.newPage(),errors=[];
  // Freeze the polling clock; these cases exercise the removal-triggered refresh, not a later poll.
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')});
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
  let status='ready',holdNext=false,failLists=false,removed=0,listReads=0;
  const staleSeen=deferred(),releaseStale=deferred(),staleFinished=deferred(),freshSeen=deferred();
  const list=()=>({logs:[{id:'pinned',name:'고정 로그',pinned:true,status,auto_excluded:status==='unconverted',uploaded:1,bytes:50,prepared_bytes:status==='ready'?200:0,video:true,video_download:'qcamera.ts'}],concurrency:1,auto_convert:true,keep_original_video:true,max_upload_mb:512,storage_used_bytes:250});
  await page.route('https://rv.test/**',async route=>{
   const p=new URL(route.request().url()).pathname;
   if(p==='/api/logs'){
    listReads++;const snapshot=list();
    if(holdNext){holdNext=false;staleSeen.resolve();await releaseStale.promise;try{await route.fulfill({json:snapshot})}catch{}finally{staleFinished.resolve()}return}
    if(removed)freshSeen.resolve();
    return failLists?route.fulfill({status:500,json:{error:'목록 조회 실패'}}):route.fulfill({json:snapshot});
   }
   if(p==='/api/logs/pinned/prepared'){
    assert.equal(route.request().method(),'DELETE');assert.equal(new URL(route.request().url()).search,'','individual removal can include a pinned recording');
    removed++;status='unconverted';if(scenario==='failed')failLists=true;
    return route.fulfill({json:{status}});
   }
   if(p==='/api/progress')return route.fulfill({json:{progress:{}}});
   if(p==='/api/settings/storage')return route.fulfill({status:404,json:{error:'not_found'}});const name=p==='/'?'library.html':p.replace('/assets/','');
   return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'image/svg+xml'});
  });
  try{
   await page.goto('https://rv.test/');await page.locator('.log-row .replay').waitFor();assert(await page.locator('.pin-badge').isVisible());
   if(scenario==='stale'){holdNext=true;await page.evaluate(()=>{void refresh()});await staleSeen.promise}
   const postRemovalRead=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/logs'&&removed>0,{timeout:2000});
   await page.locator('.log-row .recording-more>summary').click();await page.getByRole('button',{name:'제거',exact:true}).click();
   await postRemovalRead;await freshSeen.promise;
   await page.locator('.log-row').getByRole('button',{name:'변환',exact:true}).waitFor({timeout:2000});
   assert.equal(removed,1);assert.equal(await page.locator('.replay').count(),0,scenario+': successful removal immediately removes the replay action');
   assert((await page.locator('.state').textContent()).includes('수동 변환 필요'));assert(await page.locator('.pin-badge').isVisible());
   if(scenario==='stale'){
    releaseStale.resolve();await staleFinished.promise;
    await page.evaluate(()=>new Promise(resolve=>queueMicrotask(resolve)));
    assert.equal(await page.locator('.replay').count(),0,'the older ready response cannot restore replay');
    assert.equal(listReads,3,'removal refresh runs without waiting for a periodic poll');
   }else{
    // A single failed read retries quietly after a second; the repeated failure is shown.
    await page.waitForFunction(()=>!document.getElementById('refresh').classList.contains('is-loading'));assert(await page.locator('#error').isHidden(),'one failed read is not shown yet');
    await page.clock.runFor(1000);
    await page.waitForFunction(()=>document.getElementById('error').textContent.includes('로그 목록을 읽을 수 없습니다.'));
    assert.equal(await page.locator('.replay').count(),0,'a failed list read cannot retain the removed replay action');
   }
   assert.deepEqual(errors,[]);
  }finally{releaseStale.resolve();await context.close()}
 }
}

// 데이터만 다시 변환: segments stay playable, a request is sent in parts, stopped by its own id and followed by its outcomes.
async function checkDataRefresh(browser){
 const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce'}),errors=[],sent=[],cancels=[],dialogs=[];
 const hex=n=>n.toString(16).padStart(32,'0'),drive='000004f9--ebc0fa9a1d',name=i=>`0000${(100+Math.floor(i/60)).toString(16).padStart(4,'0')}--${'a'.repeat(10)}--${i%60}`;
 const make=(i,extra={})=>({id:hex(i+1),name:name(i),status:'ready',uploaded:1700000000-i,duration:60,bytes:50,prepared_bytes:20,video:true,conversion_revision:1,...extra});
 let logs=[],progress={},wait=null,hold=null,skip=()=>null;
 const page=await context.newPage();
 const serve=page=>{
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>{dialogs.push(d.message());void d.accept()});
  return page.route('https://rv.test/**',async route=>{
   const request=route.request(),p=new URL(request.url()).pathname;
   if(p==='/api/logs')return route.fulfill({json:{view:'summary',logs,concurrency:1,auto_convert:false,keep_original_video:true,max_upload_mb:512,storage_used_bytes:0,...wait?{data_refresh_wait:wait}:{}}});
   if(p==='/api/progress')return route.fulfill({json:{progress}});
   if(p==='/api/logs/reparse'){
    const body=request.postDataJSON();assert.equal(request.headers()['x-roadviewer-request'],'1');sent.push(body);if(hold)await hold;
    const answer={request:body.request,queued:[],joined:[],skipped:[]};
    for(const id of body.ids){
     const log=logs.find(l=>l.id===id),reason=skip(log);if(reason){answer.skipped.push({id,reason});continue}
     const busy=log.data_refresh?.state==='queued';answer[busy?'joined':'queued'].push(id);
     log.data_refresh={...log.data_refresh,state:'queued',requests:[...(busy?log.data_refresh.requests:[]),body.request]};
    }
    return route.fulfill({json:answer});
   }
   if(p==='/api/logs/reparse/cancel'){
    const {request:id,ids}=request.postDataJSON(),cancelled=[];cancels.push({id,ids});
    for(const log of logs){
     const r=log.data_refresh;if(!r?.requests?.includes(id)||ids&&!ids.includes(log.id))continue;
     const left=r.requests.filter(x=>x!==id),results={...r.results,[id]:'cancelled'};cancelled.push(log.id);
     log.data_refresh=left.length?{state:r.state,requests:left,results}:{results};
    }
    return route.fulfill({json:{request:id,cancelled}});
   }
   if(p.startsWith('/api/'))return route.fulfill({status:404,json:{error:'not_found'}});
   // A replay as the server starts it; what it would load beyond its shell is not there.
   if(p.startsWith('/view/'))return route.fulfill({contentType:'text/html',body:fs.readFileSync('roadviewer/app/web/shell.html','utf8').replaceAll('__ASSETS__','/assets/').replaceAll('__LIBRARY__','false').replaceAll('__LIBRARY_PRELOAD__','').replaceAll('__VERSION__','test')});
   const file='roadviewer/app/web/'+(p==='/'?'library.html':p.replace('/assets/',''));
   return fs.existsSync(file)?route.fulfill({path:file}):route.abort();
  });
 };
 const finish=(log,outcome,code)=>{const r=log.data_refresh;log.data_refresh={...outcome==='failed'?{state:'failed',code}:{},results:{...r.results,...Object.fromEntries(r.requests.map(id=>[id,outcome]))}}};
 const read=page=>page.evaluate(()=>refresh());
 const line=(page,text)=>page.waitForFunction(text=>!document.getElementById('dataRefresh').hidden&&document.getElementById('dataRefreshStatus').textContent===text,text,{timeout:10000});
 const row=(page,i)=>page.locator(`.log-row[data-id="${logs[i].id}"]`);
 const menu=async(page,i,label)=>{await row(page,i).locator('.recording-more>summary').click();await row(page,i).getByRole('button',{name:label,exact:true}).click()};
 const pick=async page=>{await page.locator('#bulkOpen').click();await page.locator('#bulkAll').check();if(!(await page.locator('#bulkReparse').isVisible()))await page.locator('#bulkMore').click();await page.locator('#bulkReparse').click()};
 try{
  // One segment: no question, playable throughout, real progress, a readable failure and a retry.
  logs=[make(0,{name:drive+'--0'}),make(1,{name:drive+'--1',status:'unconverted'})];
  await serve(page);await page.goto('https://rv.test/');await row(page,0).waitFor();
  assert(await page.locator('#dataRefresh').isHidden());
  await menu(page,0,'데이터만 다시 변환');await line(page,'데이터 갱신 중 · 0 / 1개');
  assert.deepEqual(sent.at(-1).ids,[logs[0].id]);assert.deepEqual(dialogs,[]);
  const state=row(page,0).locator('.state');
  assert.equal(await state.textContent(),'재생 가능 · 데이터 갱신 대기');assert(await row(page,0).locator('.replay').isVisible());
  logs[0].data_refresh.state='running';progress={[logs[0].id]:{stage:'log_read',percent:100}};await read(page);
  await page.waitForFunction(id=>document.querySelector(`.log-row[data-id="${id}"] .state`).textContent==='재생 가능 · 데이터 갱신 중 45%',logs[0].id);
  assert(await row(page,0).locator('.replay').isVisible());
  await page.locator('#logChips [data-filter="filter:processing"]').click();assert(await row(page,0).isVisible(),'처리 중 includes a refresh');
  await page.locator('#logChips [data-filter="filter:all"]').click();
  progress={};finish(logs[0],'failed','reparse_log_corrupt');await read(page);
  await line(page,'데이터 갱신 0개 완료 · 실패 1개');assert.equal(await state.textContent(),'재생 가능 · 데이터 갱신 실패: 원본 로그가 손상되었습니다');
  await menu(page,0,'데이터 갱신 다시 시도');await line(page,'데이터 갱신 중 · 0 / 1개');
  // Another tab asks for the same segment. Each stops only its own request.
  const other=await context.newPage();await serve(other);await other.goto('https://rv.test/');await row(other,0).waitFor();
  const mine=sent.at(-1).request;await other.evaluate(()=>dataRefresh.start([logRows.values().next().value.log]));
  const theirs=sent.at(-1).request;assert.notEqual(mine,theirs);assert.deepEqual(logs[0].data_refresh.requests,[mine,theirs]);
  // From the segment's menu as well; a tab that only follows a request is not offered that.
  const watcher=await context.newPage();await serve(watcher);await watcher.goto('https://rv.test/');await line(watcher,'데이터 갱신 중 · 0 / 1개');
  await row(watcher,0).locator('.recording-more>summary').click();assert.equal(await row(watcher,0).locator('.data-refresh-cancel').count(),0);await watcher.close();
  await read(page);await menu(page,0,'데이터 갱신 취소');await line(page,'데이터 갱신 0개 완료 · 취소 1개');
  await row(page,0).locator('.recording-more>summary').click();assert.equal(await row(page,0).locator('.data-refresh-cancel').count(),0,'the other request is not ours to cancel');await page.keyboard.press('Escape');
  assert.deepEqual(cancels,[{id:mine,ids:[logs[0].id]}]);assert.deepEqual(logs[0].data_refresh.requests,[theirs]);
  await read(other);await line(other,'데이터 갱신 중 · 0 / 1개');
  finish(logs[0],'done');await read(other);await line(other,'데이터 갱신 1개 완료');await other.close();
  // The outcome survives a reload until it is closed.
  await page.reload();await line(page,'데이터 갱신 0개 완료 · 취소 1개');
  // An outcome the segment no longer keeps is said to be unknown, not counted as done.
  const kept=logs[0].data_refresh;logs[0].data_refresh={results:{}};await read(page);await line(page,'데이터 갱신 0개 완료 · 확인 불가 1개');logs[0].data_refresh=kept;await read(page);
  await page.locator('#dataRefreshClose').click();assert(await page.locator('#dataRefresh').isHidden());
  await page.reload();await row(page,0).waitFor();assert(await page.locator('#dataRefresh').isHidden());

  // Only the tab that asked can stop it: not one it opened (which starts with a copy of its sessionStorage), nor one that merely follows.
  await read(page);await menu(page,0,'데이터만 다시 변환');await line(page,'데이터 갱신 중 · 0 / 1개');cancels.length=0;
  const asked=sent.at(-1).request,stop=page=>page.locator('#dataRefreshStop'),cancelItem=page=>row(page,0).locator('.data-refresh-cancel');
  assert(await stop(page).isVisible());assert.equal(await cancelItem(page).count(),1);
  const [opened]=await Promise.all([context.waitForEvent('page'),page.evaluate(()=>{window.open('about:blank')})]);
  assert(await opened.evaluate(id=>Object.values(sessionStorage).some(v=>v.includes(id)),asked),'the opened tab has the copy');
  const follower=await context.newPage();
  // The same from a replay that was just reloaded, before the list is back.
  await page.goto('https://rv.test/view/'+logs[0].id+'/');await page.reload();
  const [replayed]=await Promise.all([context.waitForEvent('page'),page.evaluate(()=>{window.open('about:blank')})]);
  assert(await replayed.evaluate(id=>Object.values(sessionStorage).some(v=>v.includes(id)),asked));
  for(const tab of [opened,follower,replayed]){
   await serve(tab);await tab.goto('https://rv.test/');await line(tab,'데이터 갱신 중 · 0 / 1개');
   for(const again of [false,true]){
    if(again){await tab.reload();await line(tab,'데이터 갱신 중 · 0 / 1개')}
    assert(await stop(tab).isHidden());assert.equal(await cancelItem(tab).count(),0);
    await tab.evaluate(async()=>{document.getElementById('dataRefreshStop').click();await dataRefresh.cancel(logRows.values().next().value.log)});
   }
   await tab.close();
  }
  assert.deepEqual(cancels,[]);assert.deepEqual(logs[0].data_refresh.requests,[asked]);
  await page.goto('https://rv.test/');await line(page,'데이터 갱신 중 · 0 / 1개');assert.equal(await cancelItem(page).count(),1);
  await page.reload();await line(page,'데이터 갱신 중 · 0 / 1개');assert.equal(await cancelItem(page).count(),1);
  await stop(page).click();await line(page,'데이터 갱신 0개 완료 · 취소 1개');assert.deepEqual(cancels,[{id:asked,ids:undefined}]);
  // In the Ingress frame a reload of the page around it makes a new frame; it is still the same tab.
  const host=await context.newPage();await serve(host);await host.route('https://rv.test/host',route=>route.fulfill({contentType:'text/html',body:'<iframe src="/" width="390" height="800"></iframe>'}));
  const inFrame=async()=>{const frame=await (await host.waitForSelector('iframe')).contentFrame();await frame.waitForSelector('.log-row');return frame};
  await host.goto('https://rv.test/host');let frame=await inFrame();await frame.evaluate(()=>dataRefresh.start([logRows.values().next().value.log]));
  const framed=sent.at(-1).request;assert.notEqual(framed,asked);await host.reload();frame=await inFrame();
  await frame.locator('#dataRefreshStop').click();await frame.waitForFunction(()=>document.getElementById('dataRefreshStatus').textContent.includes('취소 1개'));
  assert.deepEqual(cancels.at(-1),{id:framed,ids:undefined});await host.close();

  // 1,001 segments go in three parts; reasons for skipped ones are counted, and a wait is named.
  logs=Array.from({length:1001},(_,i)=>make(i,i===1000?{name:drive+'--7'}:{}));sent.length=0;dialogs.length=0;skip=log=>log.id===hex(3)?'reparse_local_unsupported':null;
  await read(page);await pick(page);
  await line(page,'데이터 갱신 중 · 0 / 1000개 · 건너뜀 1개 (재생 데이터가 NAS에 있는 구간만 지원합니다 1개)');
  assert.deepEqual(sent.map(s=>s.ids.length),[500,500,1]);assert.equal(new Set(sent.map(s=>s.request)).size,1);
  assert.equal(dialogs.length,1);assert(dialogs[0].startsWith('1001개 구간의 데이터만')&&!dialogs[0].includes('원본 로그 약'),'an unknown size is not stated');
  wait='archive';for(const log of logs.slice(5,15))finish(log,'done');await read(page);
  await line(page,'데이터 갱신 중 · 10 / 1000개 · 원본 저장소 연결 대기 · 건너뜀 1개 (재생 데이터가 NAS에 있는 구간만 지원합니다 1개)');
  await page.locator('#dataRefreshStop').click();
  await line(page,'데이터 갱신 10개 완료 · 취소 990개 · 건너뜀 1개 (재생 데이터가 NAS에 있는 구간만 지원합니다 1개)');wait=null;skip=()=>null;
  // Stopped while a part is on its way: nothing more is sent and that part is withdrawn as well.
  for(const log of logs)delete log.data_refresh;await read(page);sent.length=0;let release;hold=new Promise(done=>release=done);
  await page.locator('#bulkMore').click();await page.locator('#bulkReparse').click();await page.waitForFunction(()=>!document.getElementById('dataRefreshStop').hidden);
  await page.locator('#dataRefreshStop').click();assert(await page.locator('#dataRefreshStop').isDisabled());release();hold=null;
  await line(page,'데이터 갱신 0개 완료 · 취소 500개 · 전송 못 함 501개');assert.equal(sent.length,1);
  assert(logs.every(log=>!log.data_refresh?.state));

  // Layout: no sideways scroll or clipped control around the widths where the bar changes, in both themes.
  logs=[make(0,{name:drive+'--0',data_refresh:{state:'failed',code:'reparse_unsupported',results:{}},pinned:true,tags:Array.from({length:6},(_,i)=>({name:'긴 태그 이름 '+i,color:'mint'}))}),make(1,{name:drive+'--1'})];
  await page.locator('#bulkClose').click();await read(page);
  for(const width of [390,1099,1100,1280])for(const theme of ['dark','light']){
   await page.setViewportSize({width,height:844});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
   await page.locator('#bulkOpen').click();await page.locator('#bulkAll').check();if(width<1100)await page.locator('#bulkMore').click();
   const boxes=await page.evaluate(()=>({over:document.documentElement.scrollWidth-innerWidth,items:['bulkReparse','bulkExport','bulkClose','bulkBar','dataRefresh','dataRefreshClose'].map(id=>{const b=document.getElementById(id).getBoundingClientRect();return {id,left:b.left,right:b.right,height:b.height}})}));
   assert(boxes.over<=0,`${width}: ${boxes.over}px sideways`);
   for(const b of boxes.items){assert(b.left>=0&&b.right<=width+.5,`${width} ${b.id} ${b.left}-${b.right}`);assert(b.height>=43.5,`${width} ${b.id} is ${b.height}px high`)}
   if(process.env.REFRESH_SHOTS){fs.mkdirSync(process.env.REFRESH_SHOTS,{recursive:true});await page.screenshot({path:`${process.env.REFRESH_SHOTS}/${width}-${theme}.png`})}
   await page.locator('#bulkClose').click();
  }
  assert.deepEqual(errors,[]);
 }finally{await context.close()}
}

async function checkWaitingUploadAndStalePrepared(browser){
 const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 const drive='000004ad--1122334455',mb=1048576;
 let waitingProgress={stage:'waiting_upload',percent:0};
 const makeLogs=()=>[
  {id:'wait_stale',name:`${drive}--0`,status:'queued',progress:waitingProgress,prepared_stale:true,uploaded:1700000004,duration:60,bytes:50*mb,prepared_bytes:40*mb,video:true},
  {id:'plain_queued',name:`${drive}--1`,status:'queued',uploaded:1700000003,duration:60,bytes:50*mb,prepared_bytes:10*mb,video:true},
  {id:'mem_stale',name:`${drive}--2`,status:'processing',progress:{stage:'waiting_memory',percent:0},prepared_stale:true,uploaded:1700000002,duration:60,bytes:50*mb,prepared_bytes:20*mb,video:true},
  {id:'ready_row',name:`${drive}--3`,status:'ready',prepared_stale:true,uploaded:1700000001,duration:60,bytes:50*mb,prepared_bytes:40*mb,video:true},
 ];
 await page.route('https://rv.test/**',route=>{
  const p=new URL(route.request().url()).pathname;
  if(p==='/api/logs')return route.fulfill({json:{view:'summary',logs:makeLogs(),concurrency:1,auto_convert:true,keep_original_video:true,max_upload_mb:512,storage_used_bytes:310*mb}});
  if(p==='/api/progress')return route.fulfill({json:{progress:{...(waitingProgress?{wait_stale:waitingProgress}:{}),mem_stale:{stage:'waiting_memory',percent:0}}}});
  if(p==='/api/settings/storage')return route.fulfill({status:404,json:{error:'not_found'}});
  const name=p==='/'?'library.html':p.replace('/assets/',''),file='roadviewer/app/web/'+name;
  if(!fs.existsSync(file))return route.abort();
  return route.fulfill({path:file});
 });
 try{
  await page.goto('https://rv.test/');
  const card=page.locator(`.log-route[data-route="${drive}"]`);
  await card.waitFor();
  assert((await card.locator('.route-seg[data-id="wait_stale"]').getAttribute('title')).includes('업로드 완료 대기 중'));
  if(!(await card.evaluate(e=>e.open)))await card.getByRole('button',{name:'구간 펼치기'}).click();
  const waitRow=card.locator('.log-row[data-id="wait_stale"]');
  await waitRow.waitFor();
  assert.equal(await waitRow.locator('.state').textContent(),'업로드 완료 대기 중');
  const waitMeta=await waitRow.locator('.log-meta').textContent();
  assert(waitMeta.includes('이전 변환 40.0 MB'),waitMeta);
  assert(!waitMeta.includes('· 변환 40.0 MB'),waitMeta);

  const plainRow=card.locator('.log-row[data-id="plain_queued"]');
  assert.equal(await plainRow.locator('.state').textContent(),'대기 중');
  const plainMeta=await plainRow.locator('.log-meta').textContent();
  assert(plainMeta.includes('· 변환 10.0 MB'),plainMeta);
  assert(!plainMeta.includes('이전 변환'),plainMeta);

  const memRow=card.locator('.log-row[data-id="mem_stale"]');
  assert.equal(await memRow.locator('.state').textContent(),'메모리 대기 중');
  assert((await memRow.locator('.log-meta').textContent()).includes('이전 변환 20.0 MB'));

  const readyRow=card.locator('.log-row[data-id="ready_row"]');
  assert.equal(await readyRow.locator('.state').textContent(),'재생 가능');
  const readyMeta=await readyRow.locator('.log-meta').textContent();
  assert(readyMeta.includes('· 변환 40.0 MB'),readyMeta);
  assert(!readyMeta.includes('이전 변환'),readyMeta);

  // Clearing waiting_upload restores plain queued label via /api/progress and /api/logs.
  waitingProgress=null;
  await page.evaluate(()=>refreshProgress());
  assert.equal(await waitRow.locator('.state').textContent(),'대기 중');
  waitingProgress={stage:'waiting_upload',percent:0};
  await page.evaluate(()=>refresh());
  assert.equal(await waitRow.locator('.state').textContent(),'업로드 완료 대기 중');

  for(const width of [320,390,1280]){
   await page.setViewportSize({width,height:844});
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`no horizontal overflow at ${width}px`);
  }
  assert.deepEqual(errors,[]);
 }finally{await context.close()}
}

(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  await checkDriveConversion(browser);
  console.log('PASS: mixed drive conversion, hidden segments, duplicate click, partial failure and expanded segment conversion');
  if(process.argv.includes('--drive-conversion'))return;
  require('./browser-helpers.cjs').openRouteGroups(browser);
  const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  let keep=true,automatic=true,status='ready',excluded=false,fail=false,converted=0,removed=0,deleted=0;
  await page.route('https://rv.test/**',route=>{
   const p=new URL(route.request().url()).pathname;
   if(p==='/api/logs')return route.fulfill({json:{logs:deleted?[]:[{id:'one',name:'test',status,auto_excluded:excluded,uploaded:1,bytes:50,prepared_bytes:status==='ready'?200:0,video:true,video_download:keep?'qcamera.ts':'camera.mp4'}],concurrency:1,auto_convert:automatic,keep_original_video:keep,max_upload_mb:512,storage_used_bytes:250}});
   if(p==='/api/progress')return route.fulfill({json:{progress:{}}});
   if(p==='/api/settings/processing'){
    if(fail)return route.fulfill({status:500,json:{error:'설정 저장 실패'}});
    const body=route.request().postDataJSON();if('auto_convert' in body)automatic=body.auto_convert;if('keep_original_video' in body)keep=body.keep_original_video;return route.fulfill({json:{concurrency:1,auto_convert:automatic,keep_original_video:keep}});
   }
   if(p.endsWith('/prepared')){assert.equal(route.request().method(),'DELETE');removed++;status='unconverted';excluded=true;return route.fulfill({json:{status}})}
   if(p.endsWith('/convert')){converted++;status='queued';return route.fulfill({json:{status}})}
   if(p==='/api/logs/one'){deleted++;return route.fulfill({json:{deleted:'one'}})}
   if(p==='/api/settings/storage')return route.fulfill({status:404,json:{error:'not_found'}});const name=p==='/'?'library.html':p.replace('/assets/','');return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'image/svg+xml'});
  });
  await page.goto('https://rv.test/');await page.waitForFunction(()=>!document.getElementById('autoConvert').disabled);
  // Conversion settings and guides live in the 설정 tab.
  await showTab(page,'settings');
  assert(await page.getByRole('heading',{name:'변환 기본 설정'}).isVisible());assert.equal(await page.locator('.status-guide dt').count(),5);assert.equal(await page.locator('#panel-settings>.conversion-info').count(),1);
  await showTab(page,'logs');
  const more=page.locator('.log-row .recording-more>summary');
  assert.equal(await page.getByRole('button',{name:'제거',exact:true}).isVisible(),false);
  assert.equal(await page.getByRole('link',{name:'영상 다운로드',exact:true}).isVisible(),false);
  await more.click();await page.getByRole('button',{name:'제거',exact:true}).waitFor({timeout:2000});
  assert((await page.getByRole('link',{name:'영상 다운로드',exact:true}).getAttribute('href')).endsWith('/download/video'));
  await page.evaluate(()=>refresh());assert(await page.locator('.log-row .recording-more').evaluate(e=>e.open),'polling keeps menu open');
  await page.keyboard.press('Escape');assert.equal(await page.locator('.log-row .recording-more').evaluate(e=>e.open),false);
  await more.click();await page.getByRole('heading',{name:'로그',exact:true}).click();
  assert.equal(await page.locator('.log-row .recording-more').evaluate(e=>e.open),false,'outside click closes menu');
  await showTab(page,'settings');
  const guide=page.locator('.conversion-info');
  await guide.locator(':scope > summary').click();await page.waitForFunction(()=>localStorage.getItem('roadviewer-conversion-guide-open')==='false');
  await page.reload();assert.equal(await guide.evaluate(e=>e.open),false,'guide stays collapsed after reload');
  await guide.locator(':scope > summary').click();await page.waitForFunction(()=>localStorage.getItem('roadviewer-conversion-guide-open')==='true');
  await page.reload();assert.equal(await guide.evaluate(e=>e.open),true,'guide stays expanded after reload');
  await page.getByRole('switch',{name:'자동 변환'}).uncheck();await page.waitForFunction(()=>document.getElementById('autoConvertState').textContent==='꺼짐');assert.equal(automatic,false);
  await page.reload();assert.equal(await page.getByRole('switch',{name:'자동 변환'}).isChecked(),false);
  // HARS: check() reads the switch back after its click, and the failed save may already have turned it off again by
  // then (seen on a loaded machine). The change event records what the click did; the rollback is read after the error.
  await page.evaluate(()=>{window.hcAutoConvertChanges=[];document.getElementById('autoConvert').addEventListener('change',e=>hcAutoConvertChanges.push(e.target.checked))});
  fail=true;await page.getByRole('switch',{name:'자동 변환'}).click();await page.waitForFunction(()=>document.getElementById('error').textContent==='설정 저장 실패');
  assert.deepEqual(await page.evaluate(()=>hcAutoConvertChanges),[true],'the click turns the switch on once');assert.equal(await page.getByRole('switch',{name:'자동 변환'}).isChecked(),false);fail=false;
  assert.equal(await page.locator('#panel-settings').locator('#autoConvert, #concurrency').count(),2);
  assert.equal(await page.locator('#keepOriginalVideo').count(),0);
  assert((await page.locator('#panel-settings').textContent()).includes('재압축 없이 MP4'));
  await showTab(page,'logs');
  page.on('dialog',d=>d.accept());await more.click();await page.getByRole('button',{name:'제거',exact:true}).click();await page.locator('.log-row').getByRole('button',{name:'변환',exact:true}).waitFor();assert.equal(removed,1);assert.equal(await page.locator('.replay').count(),0);assert((await page.locator('.state').textContent()).includes('수동 변환 필요'));
  await more.click();assert.equal(await page.getByRole('button',{name:'제거',exact:true}).count(),0);assert(await page.getByRole('button',{name:'완전 삭제',exact:true}).isVisible());
  await page.keyboard.press('Escape');await page.locator('.log-row').getByRole('button',{name:'변환',exact:true}).click();await page.locator('.log-row').getByRole('button',{name:'대기 중',exact:true}).waitFor();assert.equal(converted,1);assert(await page.locator('.log-row').getByRole('button',{name:'대기 중',exact:true}).isDisabled());
  await more.click();assert(await page.getByRole('button',{name:'제거',exact:true}).isEnabled());await page.getByRole('button',{name:'제거',exact:true}).click();await page.locator('.log-row').getByRole('button',{name:'변환',exact:true}).waitFor();assert.equal(removed,2,'queued conversion can be cancelled from the menu');
  status='processing';await page.evaluate(()=>refresh());assert(await page.locator('.log-row').getByRole('button',{name:'처리 중',exact:true}).isDisabled());
  status='error';await page.evaluate(()=>refresh());assert(await page.locator('.log-row').getByRole('button',{name:'변환',exact:true}).isEnabled());
  status='ready';await page.evaluate(()=>refresh());await more.click();assert(await page.getByRole('button',{name:'제거',exact:true}).isEnabled());assert(await page.locator('.log-row').getByRole('link',{name:'재생',exact:true}).isVisible());
  for(const width of [320,390,1280]){await page.setViewportSize({width,height:844});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));const box=await page.locator('.log-row .recording-menu').boundingBox();assert(box.x>=0&&box.x+box.width<=width);}
  await page.getByRole('button',{name:'완전 삭제',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.log-row').length===0);assert.equal(deleted,1);assert.deepEqual(errors,[]);
  await checkRemovalRefresh(browser);
  await checkWaitingUploadAndStalePrepared(browser);
  await checkDataRefresh(browser);
  console.log('PASS: automatic conversion toggle, persistence/error rollback, guide, convert/remove states, complete delete, responsive widths, removal refresh races and waiting_upload/prepared_stale labels, data refresh (parts, stop, tabs, reload, layout)');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
