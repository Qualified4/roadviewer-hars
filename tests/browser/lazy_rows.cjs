// Folded drive cards show at once; their segment rows are built afterwards in idle-time slices. A card opened first builds
// its own rows before the fold measures them, selection mode works from the data without building rows, and
// filters/counts work from the data.
const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {settleLayout}=require('./browser-helpers.cjs');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  // Idle callbacks wait in a queue the test runs by hand (deadline: no idle time left, so each slice is ~2 ms).
  await context.addInitScript(()=>{window.__idle=[];window.requestIdleCallback=callback=>{window.__idle.push(callback);return window.__idle.length};window.cancelIdleCallback=()=>{}});
  let tagged=false,unchanged=0;
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  const drives=['aaaaaaaaaa','bbbbbbbbbb','cccccccccc'];
  const logs=drives.flatMap((hash,d)=>Array.from({length:40},(_,i)=>({id:`${d}-${i}`,name:`0000039${d}--${hash}--${39-i}`,status:'ready',bytes:10,prepared_bytes:20,uploaded:1700000000-d*3600+i,video:true,tags:i===7?[{name:'찾기',color:'blue'}]:[]})));
  await page.route('**/*',route=>{
   const p=new URL(route.request().url()).pathname;
   if(p==='/api/logs'){
    // tagged: the list carries an ETag and an unchanged one is answered 304, as HARS does.
    if(tagged&&route.request().headers()['if-none-match']==='"long"'){unchanged++;return route.fulfill({status:304})}
    return route.fulfill({json:{logs,concurrency:1,auto_convert:false,max_upload_mb:512,storage_used_bytes:0},headers:tagged?{ETag:'"long"'}:{}});
   }
   if(p==='/api/progress')return route.fulfill({json:{progress:{}}});
   if(p.endsWith('/thumbnail'))return route.fulfill({body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64'),contentType:'image/png'});
   if(p.startsWith('/api/'))return route.fulfill({status:404,json:{error:'not_found'}});
   const name=p==='/'?'library.html':p.replace('/assets/',''),file='roadviewer/app/web/'+name;
   if(!fs.existsSync(file))return route.abort();
   return route.fulfill({body:fs.readFileSync(file),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.svg')?'image/svg+xml':name.endsWith('.woff2')?'font/woff2':'application/octet-stream'});
  });
  const rowCount=(selector='#list')=>page.evaluate(selector=>document.querySelectorAll(selector+' .log-row').length,selector);
  const card=i=>`.log-route[data-route="0000039${i}--${drives[i]}"]`;
  const slice=()=>page.evaluate(()=>{const callback=window.__idle.shift();if(!callback)return false;callback({didTimeout:false,timeRemaining:()=>0});return true});
  const load=async()=>{await page.goto('https://rv.test/');await page.waitForFunction(()=>document.querySelectorAll('.log-route').length===3)};

  // 1. Cards first: summaries are complete, no row exists yet, and a poll with the same list builds none.
  await load();
  assert.equal(await rowCount(),0,'no segment row is built with the cards');
  assert.deepEqual(await page.locator('.log-route-count').allTextContents(),['40개 구간','40개 구간','40개 구간']);
  assert.equal(await page.locator(card(0)+' .route-bar .route-seg').count(),20,'the card bar is drawn from the data');
  await page.evaluate(()=>refresh());assert.equal(await rowCount(),0,'polling leaves rows of folded cards queued');
  // Search and tag counts work from the data, without rows.
  await page.locator('#logSearch').fill('찾기');
  assert.equal(await page.locator(card(1)+' .log-route-count').textContent(),'1 / 40개 구간');
  assert.equal(await page.locator('#tagFilterStatus').textContent(),'3개 로그 표시 중');
  assert.equal(await rowCount(),0);
  await page.locator('#logSearch').fill('');

  // 2. Opening a long card (>20 segments) before its rows exist: mounts the initial viewport chunk immediately on tap
  // and streams the remaining rows over animation frames in ascending segment order while folding cleanly.
  const opened=await page.evaluate(selector=>{
   const element=document.querySelector(selector),from=element.getBoundingClientRect().height;element.querySelector('.log-route-chevron').click();
   const rows=[...element.querySelectorAll('.log-route-segments>.log-row')];
   return {from,rows:rows.length,order:rows.map(row=>row.querySelector('.recording-name-text')?.textContent||row.textContent).slice(0,3),update:rows.every(row=>row.classList.contains('is-update')),folding:element.classList.contains('is-folding'),open:element.open,animations:element.getAnimations().length};
  },card(1));
  assert(opened.rows>=12&&opened.rows<40,'long card mounts only the initial viewport chunk synchronously: '+opened.rows);
  assert(opened.update,'unfolded rows skip the new-row entrance');
  assert(opened.folding&&opened.open&&opened.animations>0,'the card unfolds with the fold animation: '+JSON.stringify(opened));
  await page.waitForFunction(selector=>document.querySelectorAll(selector+' .log-row').length===40,card(1));
  await settleLayout(page,'#panel-logs');
  const body=await page.locator(card(1)+'>.log-route-segments').boundingBox();assert(body.height>40*40,'the unfolded body holds the rows: '+body.height);
  const segments=await page.locator(card(1)+' .log-row').evaluateAll(rows=>rows.map(row=>row.dataset.id));
  assert.deepEqual(segments,Array.from({length:40},(_,i)=>`1-${39-i}`),'segments ascending (segment 0 first)');
  assert.equal(await rowCount(),40,'other cards are still waiting');

  // 3. The rest fills in the background in several short slices, a whole card at a time.
  let slices=0,partial=false;
  while(await slice()){slices++;const n=await rowCount();if(n%40)partial=true}
  assert(slices>=3,'the background build is split into slices: '+slices);assert(!partial,'a folded card shows its rows all at once');
  assert.equal(await rowCount(),120,'every row exists after the background build');
  assert.equal(await page.locator(card(0)+' .log-row').first().getAttribute('data-id'),'0-39');
  // A code-set [open] (no click) still finds its rows before the next frame.
  await load();
  const programmatic=await page.evaluate(async selector=>{const element=document.querySelector(selector);element.open=true;await Promise.resolve();return element.querySelectorAll('.log-row').length},card(2));
  assert.equal(programmatic,40,'a card opened by code builds its rows');

  // 4. Selection mode works on every segment, built or not, without building rows: the selection is data, a card or row
  // that is built later takes it on, and every count comes from the data.
  await load();assert.equal(await rowCount(),0);
  await page.locator('#bulkOpen').click();await page.locator('#bulkBar').waitFor();
  assert.equal(await rowCount(),0,'entering selection builds no row');
  assert.equal(await page.locator('.route-select input').count(),3,'every mounted card gets its checkbox');
  await page.locator('#bulkAll').check();assert.equal(await page.locator('#bulkCount').textContent(),'120개 구간 선택');assert.equal(await rowCount(),0,'select all builds no row');
  assert.deepEqual(await page.locator('.route-selection-count').allTextContents(),['40 / 40개 구간','40 / 40개 구간','40 / 40개 구간']);
  assert(await page.locator(card(0)+' .route-select input').isChecked());
  // A card unfolded after select all shows its rows already selected (chunked: the first rows, then the rest).
  await page.locator(card(0)+' .log-route-chevron').click();await page.waitForFunction(selector=>document.querySelectorAll(selector+' .log-row').length===40,card(0));
  assert.equal(await page.locator(card(0)+' .segment-select input:checked').count(),40,'rows built later take the selection');
  assert.equal(await page.locator(card(0)+' .log-row.is-selected').count(),40);
  await page.locator(card(0)+' .segment-select input').first().uncheck();
  assert.equal(await page.locator(card(0)+' .route-selection-count').textContent(),'39 / 40개 구간');assert(await page.locator(card(0)+' .route-select input').evaluate(e=>e.indeterminate));
  assert.equal(await page.locator('#bulkCount').textContent(),'119개 구간 선택');assert(await page.locator('#bulkAll').evaluate(e=>e.indeterminate));
  // A folded card's checkbox clears and selects all its segments from the data.
  await page.locator(card(2)+' .route-select input').uncheck();assert.equal(await page.locator('#bulkCount').textContent(),'79개 구간 선택');
  assert.equal(await rowCount(card(2)),0,'a folded card stays unbuilt');
  await page.locator(card(2)+' .route-select input').check();assert.equal(await page.locator('#bulkCount').textContent(),'119개 구간 선택');
  // Select all under a filter changes only the segments it shows (folded cards included); hidden ones keep their state.
  await page.locator('#bulkAll').check();await page.locator('#bulkAll').uncheck();assert.equal(await page.locator('#bulkCount').textContent(),'0개 구간 선택');
  await page.locator('#logSearch').fill('찾기');await page.locator('#bulkAll').check();
  assert.equal(await page.locator('#bulkCount').textContent(),'3개 구간 선택');assert.equal(await page.locator(card(1)+' .route-selection-count').textContent(),'1 / 40개 구간');
  await page.locator('#logSearch').fill('');assert.equal(await page.locator('#bulkCount').textContent(),'3개 구간 선택');
  // A card unfolded mid-selection takes the current state: only its one selected segment is checked.
  await page.locator(card(2)+' .log-route-chevron').click();await page.waitForFunction(selector=>document.querySelectorAll(selector+' .log-row').length===40,card(2));
  assert.deepEqual(await page.locator(card(2)+' .segment-select input:checked').evaluateAll(els=>els.map(e=>e.value)),['2-7']);
  // Leaving selection clears it; the rows built meanwhile lose their highlight.
  await page.locator('#bulkClose').click();await page.locator('#bulkBar').waitFor({state:'hidden'});
  assert.equal(await page.locator('.log-row.is-selected').count(),0);

  // 5. A long list: the background fills the cards that start within the first 120 rows; a card further down gets its
  // rows when it opens. The 3-second poll of an unchanged list (304) leaves the page as it is, including on an explicit refresh.
  drives.push('dddddddddd','eeeeeeeeee');tagged=true;
  for(const d of [3,4])logs.push(...Array.from({length:40},(_,i)=>({id:`${d}-${i}`,name:`0000039${d}--${drives[d]}--${39-i}`,status:'ready',bytes:10,prepared_bytes:20,uploaded:1700000000-d*3600+i,video:true,tags:[]})));
  await page.goto('https://rv.test/');await page.waitForFunction(()=>document.querySelectorAll('.log-route').length===5);
  while(await slice());
  assert.equal(await rowCount(),120,'the background stops after the cards near the top');
  assert.equal(await rowCount(card(3)),0);assert.equal(await rowCount(card(4)),0);
  assert.equal(await page.locator(card(4)+' .log-route-count').textContent(),'40개 구간','a card without rows still counts its segments');
  await page.locator(card(4)+'>summary').click();await page.waitForFunction(selector=>document.querySelectorAll(selector+' .log-row').length===40,card(4));
  assert.equal(await rowCount(card(3)),0,'opening one card builds only its own rows');
  const count=page.locator(card(0)+' .log-route-count');
  await count.evaluate(element=>{element.textContent='표시'});
  await page.evaluate(()=>refresh({poll:true}));assert.equal(unchanged,1);assert.equal(await count.textContent(),'표시','a poll of an unchanged list does not go through the list again');
  await page.evaluate(()=>refresh());assert.equal(unchanged,2);assert.equal(await count.textContent(),'표시','a refresh also skips an unchanged list');

  // 6. Long-drive (60 segments with multi-tags & thumbnails) fold/unfold regression on 390px mobile:
  // - chunked mount starts with <= 16 rows and streams all 60 in ascending order
  // - height animation is clamped near viewport height (not full 4000px+) on both open and close
  // - .log-row uses content-visibility:auto, .log-thumb uses decoding=async (.route-thumb stays sync)
  // - tags fit cleanly after rv:foldend without overflow
  const manyTags=['출근길','고속도로','야간주행','정체구간','검토필요','테스트태그'].map(name=>({name,color:'cyan'}));
  logs.length=0;
  logs.push(...Array.from({length:60},(_,i)=>({id:`long-${i}`,name:`00000999--ffffffff00--${59-i}`,status:'ready',thumbnail:true,bytes:10,prepared_bytes:20,uploaded:1700009000+i,video:true,tags:manyTags})));
  tagged=false;
  await page.setViewportSize({width:390,height:844});
  await page.goto('https://rv.test/');await page.waitForFunction(()=>document.querySelectorAll('.log-route').length===1);
  const longSel='.log-route[data-route="00000999--ffffffff00"]';
  const unfoldCheck=await page.evaluate(selector=>{
   const el=document.querySelector(selector);
   el.querySelector(':scope>summary').click();
   const anim=el.getAnimations().find(a=>a.effect.getKeyframes().some(f=>'height' in f));
   const frames=anim?.effect.getKeyframes()||[];
   const bodyAnim=el.querySelector('.log-route-segments').getAnimations().find(a=>!a.effect.pseudoElement);
   const bodyFrames=bodyAnim?.effect.getKeyframes()||[];
   return {
    initialRows:el.querySelectorAll('.log-row').length,
    fromH:frames.length?parseFloat(frames[0].height):0,
    toH:frames.length?parseFloat(frames.at(-1).height):0,
    hasClip:bodyFrames.some(f=>f.clipPath&&f.clipPath!=='none'),
    overflow:el.style.overflow,
    headDecode:el.querySelector('.route-thumb img')?.decoding,
    rowDecode:el.querySelector('.log-thumb img')?.decoding,
   };
  },longSel);
  assert(unfoldCheck.initialRows>=12&&unfoldCheck.initialRows<60,'60-segment card mounts initial chunk on tap: '+unfoldCheck.initialRows);
  assert(unfoldCheck.toH>unfoldCheck.fromH&&unfoldCheck.toH<=844+200,'unfold height animation is clamped near viewport: '+unfoldCheck.toH);
  assert.equal(unfoldCheck.hasClip,false,'no per-frame clip-path animation on route card');
  assert.equal(unfoldCheck.overflow,'hidden','card clips via overflow:hidden');
  assert.equal(unfoldCheck.headDecode,'sync','card header thumbnail keeps sync decoding');
  assert.equal(unfoldCheck.rowDecode,'async','segment row thumbnail uses async decoding');
  await page.waitForFunction(selector=>document.querySelectorAll(selector+' .log-row').length===60&&!document.querySelector(selector).classList.contains('is-folding'),longSel);
  const postUnfold=await page.evaluate(selector=>{
   const el=document.querySelector(selector),rows=[...el.querySelectorAll('.log-row')];
   const firstRow=rows[0],cv=getComputedStyle(firstRow).contentVisibility;
   const overflowBtn=firstRow.querySelector('.recording-tags.is-fit .tag-overflow');
   return {count:rows.length,firstId:rows[0].dataset.id,lastId:rows.at(-1).dataset.id,cv,tagFitted:Boolean(overflowBtn&&!overflowBtn.hidden),bodyH:el.querySelector('.log-route-segments').getBoundingClientRect().height};
  },longSel);
  assert.equal(postUnfold.count,60,'all 60 segments mounted after rAF chunks');
  assert.deepEqual([postUnfold.firstId,postUnfold.lastId],['long-59','long-0'],'60 segments in ascending order');
  assert.equal(postUnfold.cv,'auto','.log-row uses content-visibility:auto');
  assert.equal(postUnfold.tagFitted,true,'deferred tag overflow fits after rv:foldend');
  assert(postUnfold.bodyH>2500,'settled card expands to natural full height: '+postUnfold.bodyH);
  // Closing a 60-segment card also clamps starting height near viewport instead of animating from 4000px+.
  const foldCheck=await page.evaluate(selector=>{
   const el=document.querySelector(selector);el.scrollIntoView({block:'start'});
   el.querySelector(':scope>summary').click();
   const anim=el.getAnimations().find(a=>a.effect.getKeyframes().some(f=>'height' in f));
   const frames=anim?.effect.getKeyframes()||[];
   return {fromH:frames.length?parseFloat(frames[0].height):0,toH:frames.length?parseFloat(frames.at(-1).height):0};
  },longSel);
  assert(foldCheck.fromH<=844+200&&foldCheck.fromH>foldCheck.toH,'closing 60-segment card clamps start height near viewport: '+JSON.stringify(foldCheck));
  await page.waitForFunction(selector=>!document.querySelector(selector).open&&!document.querySelector(selector).classList.contains('is-folding'),longSel);

  assert.deepEqual(errors,[]);
  console.log('lazy rows: cards before rows, background slices, open-before-built, selection mode, long list, unchanged poll, 60-segment fold perf ok');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
