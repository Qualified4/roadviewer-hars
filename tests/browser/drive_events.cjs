const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {settleLayout,keepControls,openRouteGroups}=require('./browser-helpers.cjs');
const shots=process.env.EVENT_SHOTS,now=Math.floor(Date.now()/1000);
const items=[{k:'signal',a:6,b:9},{k:'takeover',a:13,b:13.5},{k:'tunnel',a:21,b:30},{k:'section',a:36,b:50},{k:'brake',a:54,b:54.4},{k:'signal',a:54.1,b:56}];
const counts=[{v:1,signal:2,tunnel:1,next:['tunnel']},{v:1,tunnel:1,prev:['tunnel'],brake:1},null];
const logs=counts.map((c,i)=>({id:'record'+i,name:'0000041b--a1b2c3d4e5 / 구간 '+i,status:'ready',uploaded:now,started_at:now-600+i*60,duration:60,bytes:1e7,prepared_bytes:3e7,video:false,pinned:i===1,tags:[{name:'야간 주행',color:'blue'},{name:'고속도로',color:'slate'}],drive_summary:{engaged_ratio:.8,takeovers:2},storage_locations:{rlog:'local'}}));
logs.push({...logs[2],id:'other',name:'긴 구간 이름 '.repeat(12),tags:[],status:'error',error:'로그 확인 필요'});
const replay={route:logs[0].name,key:'events',duration:60,warnings:[],video:null,frames:[{t:0,id:0,valid:true,lanes:[],edges:[],lp:[],es:[],leads:[]}],fcwEvents:[{start:36,end:37}]};
async function serve(route){
 const p=new URL(route.request().url()).pathname;
 if(p==='/api/logs')return route.fulfill({json:{logs,concurrency:1,auto_convert:true,max_upload_mb:512}});
 if(p==='/api/logs/record0')return route.fulfill({json:{drive_events:{v:1,items,known:items.map(e=>e.k)}}});
 if(p.endsWith('/data'))return route.fulfill({json:replay});
 if(p.endsWith('/bookmarks'))return route.fulfill({json:{bookmarks:[{id:'test',time:21,title:'터널 확인'}]}});
 if(p.startsWith('/api/'))return route.fulfill({json:{progress:{}}});
 const name=p==='/'?'library.html':p.startsWith('/view/')?'index.html':p.replace('/assets/','');
 return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':name.endsWith('.woff2')?'font/woff2':name.endsWith('.png')?'image/png':'image/svg+xml'});
}
(async()=>{
 const browser=openRouteGroups(keepControls(await chromium.launch()));
 try{
 for(const [width,height] of [[390,844],[820,960],[1440,900]])for(const theme of shots?['light','dark']:['dark']){
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:shots&&width===1440?2:1,colorScheme:theme,hasTouch:true,reducedMotion:'reduce'});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(8000);
  const shot=async name=>{if(shots)await page.screenshot({scale:'css',path:shots+'/'+name+'-'+width+'-'+theme+'.png'})};
  await page.route('**/*',serve);
  logs.forEach(log=>delete log.event_counts);
  await page.goto('https://rv.test/');await page.locator('.log-row').first().waitFor();
  const heights=async()=>{await settleLayout(page,'#list');return page.locator('.log-route>summary,.log-row,#logChips').evaluateAll(es=>es.map(e=>e.getBoundingClientRect().height))};
  const before=await heights();
  logs.forEach((log,i)=>log.event_counts=counts[i]||undefined);
  await page.evaluate(()=>refresh());
  await page.locator('.route-facts .event-badge').first().waitFor();
  assert.deepEqual(await heights(),before,'badge height delta at '+width);
  assert.equal(await page.locator('.route-facts .event-badge').first().getAttribute('title'),'급감속 1 · 신호 2 · 터널 1');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot('library');
  // A long recording identity, a pin and tags must not push any controls down.
  logs[3].event_counts={v:1,section:2,signal:2,tunnel:1,brake:1};
  await page.evaluate(()=>refresh());assert.deepEqual(await heights(),before);
  delete logs[3].event_counts;await page.evaluate(()=>refresh());
  await page.locator('[data-filter=events]').click();
  for(const value of ['signal','brake'])await page.locator('.event-filter input[value='+value+']').check();
  await shot('filter');
  await page.locator('.event-filter .primary').click();
  await page.waitForFunction(()=>document.querySelectorAll('.log-row:not([hidden])').length===2);
  assert.match(await page.locator('#tagFilterStatus').textContent(),/분석 전 2개 제외/);
  await page.locator('[data-filter="filter:pinned"]').click();
  assert.equal(await page.locator('.log-row:not([hidden])').count(),1);
  await page.locator('[data-filter="filter:all"]').click();
  assert.equal(await page.locator('.log-row:not([hidden])').count(),4);
  await page.goto('https://rv.test/view/record0/');await page.locator('#play:enabled').waitFor();
  await page.locator('#driveMarkers [data-event=signal]').first().waitFor();
  assert.equal(await page.locator('#driveMarkers span').count(),5);
  assert.equal(await page.locator('#driveMarkers').textContent(),'');
  const keys=page.locator('.timeline-legend [data-event]');
  assert.deepEqual(await keys.allTextContents(),['신호 정차','터널','구간단속','급감속']);
  const samples=await keys.evaluateAll(es=>es.map(e=>{
   const mark=document.querySelector('#driveMarkers [data-event='+e.dataset.event+']');
   const r=mark.getBoundingClientRect(),color=getComputedStyle(mark).backgroundColor;
   return {color,match:color===getComputedStyle(e,'::before').backgroundColor,height:r.height,width:r.width,top:e.offsetTop};
  }));
  assert.equal(new Set(samples.map(s=>s.color)).size,4);
  assert.equal(new Set(samples.map(s=>s.top)).size,1);
  assert(samples.every(s=>s.match&&s.height>=4&&s.height<=6));
  assert.equal(samples[3].width,6);
  assert(Math.abs(samples[1].width/samples[0].width-3)<.01);
  assert.equal(await page.locator('#driveMarkers').evaluate(e=>getComputedStyle(e).pointerEvents),'none');
  await page.locator('#bookmarkTab').click();await page.locator('.drive-events summary').click();
  assert.equal(await page.locator('.drive-events button').count(),6);
  await settleLayout(page,'.drive-events');await shot('replay');
  const bar=page.locator('.playback'),box=await bar.boundingBox();
  assert(box.height<150,JSON.stringify({width,box}));
  if(shots&&width===1440&&theme==='dark')await bar.screenshot({path:shots+'/seekbar-fixed-dark.png'});
  const seek=page.locator('#seek'),time=()=>seek.evaluate(e=>e.valueAsNumber);
  const r=await seek.boundingBox(),x=at=>r.x+8+(r.width-16)*at/60,y=r.y+12;
  await page.touchscreen.tap(x(6)+3,y);assert.equal(await time(),6);
  await page.keyboard.press(']');assert.equal(await time(),13);
  await page.keyboard.press('[');assert.equal(await time(),6);
  await page.mouse.move(x(6),y);await page.mouse.down();await page.mouse.move(x(44),y,{steps:5});await page.mouse.up();
  assert(Math.abs(await time()-44)<.3);
  await page.locator('.bookmark-marker').click();assert.equal(await time(),21);
  await page.locator('.fcw-marker').click();assert.equal(await time(),36);
  await page.evaluate(()=>document.body.classList.add('transport-mini'));
  await settleLayout(page,'.playback');
  const mini=await seek.boundingBox();
  await page.touchscreen.tap(mini.x+8+(mini.width-16)*.1,mini.y+12);
  assert.equal(await time(),6);assert(await page.locator('.drive-tip').isHidden());
  let requested=false;
  page.on('request',r=>{if(new URL(r.url()).pathname==='/api/logs/record2')requested=true});
  await page.goto('https://rv.test/view/record2/');
  await page.locator('#play:enabled').waitFor();
  await page.locator('#bookmarkTab').click();await page.locator('.drive-events summary').click();
  await page.getByText('아직 분석하지 않은 구간',{exact:true}).waitFor();
  assert.equal(requested,false);assert.equal(await keys.count(),0);assert.equal(await page.locator('#driveMarkers span').count(),0);
  assert.deepEqual(errors,[]);await page.close();
 }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
