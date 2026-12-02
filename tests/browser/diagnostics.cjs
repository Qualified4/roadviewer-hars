const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const {showTab}=require('./browser-helpers.cjs');
(async()=>{
 const browser=await chromium.launch({headless:true});require('./browser-helpers.cjs').openRouteGroups(browser);
 try{
  const page=await browser.newPage({viewport:{width:1280,height:844}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const nowSec=Math.floor(Date.now()/1000);
  const devices=[
   {
    device_id:'dev1',name:'EV6 CarrotPilot',dongle_id:'dg-ev6',registered_at:nowSec-86400,last_seen:nowSec-12,revoked:false,
    online:true,carrot_web_available:true,
    heartbeat:{local_ip:'192.168.1.42',port:7000,branch:'ccnc/map-arch-v2',commit:'bd0c18655abcdef',car_name:'HYUNDAI_EV6',is_onroad:true,ts:nowSec-12,received_at:nowSec-12},
    update_status:{update_id:'upd-ui-1',state:'downloading',phase:'download',status:'running',component:'delta',progress_pct:45,downloaded_bytes:8400000,total_bytes:20000000,from_sha:'1111111111111111111111111111111111111111',to_sha:'2222222222222222222222222222222222222222',running_sha:null,message:'변경 파일 받는 중',error_code:null,inferred:false,received_at:nowSec-3,active:true},
   },
   {
    device_id:'dev2',name:'Backup Comma',dongle_id:'dg-bak',registered_at:nowSec-172800,last_seen:null,revoked:false,
    online:false,carrot_web_available:false,heartbeat:null,
    update_status:{update_id:'upd-ui-2',state:'rolled_back',phase:'rollback',status:'succeeded',component:null,progress_pct:null,downloaded_bytes:null,total_bytes:null,from_sha:'1111111111111111111111111111111111111111',to_sha:'2222222222222222222222222222222222222222',running_sha:'1111111',message:'이전 버전으로 복귀 확인 (하트비트)',error_code:null,inferred:true,received_at:nowSec-30,active:false},
   },
  ];
  let events=[
   {
    id:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',device_id:'dev1',device_name:'EV6 CarrotPilot',kind:'process_crash',
    process_name:'controlsd',pid:1420,exit_code:-11,signal:'SIGSEGV',message:null,
    branch:'ccnc/map-arch-v2',commit:'bd0c18655',car_name:'HYUNDAI_EV6',ts:nowSec-180,received_at:nowSec-179,compressed_bytes:320,
    tmux:'[controlsd] Fatal signal SIGSEGV (11)\nFrame #0 controlsd_thread\nFrame #1 main_loop',
   },
   {
    id:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',device_id:'dev1',device_name:'EV6 CarrotPilot',kind:'can_error',
    process_name:null,pid:null,exit_code:null,signal:null,message:'CAN bus timeout on bus 0',
    branch:'ccnc/map-arch-v2',commit:'bd0c18655',car_name:'HYUNDAI_EV6',ts:nowSec-600,received_at:nowSec-599,compressed_bytes:210,
    tmux_log:'can_error: bus 0 no messages for 500ms\nretrying pandad',
   },
  ];
  let snapshots=[
   {
    id:'cccccccccccccccccccccccccccccccc',device_id:'dev1',device_name:'EV6 CarrotPilot',trigger:'onroad_60s',
    params_hash:'h2',changed_keys_count:3,has_tmux_log:true,
    branch:'ccnc/map-arch-v2',commit:'bd0c18655',car_name:'HYUNDAI_EV6',ts:nowSec-120,received_at:nowSec-119,compressed_bytes:480,
    toggle_values:{CruiseSpeed:110,AutoLaneChange:true,AddedKey:42},
    tmux_log:'onroad 60s capture ok\nparams dumped',
   },
   {
    id:'dddddddddddddddddddddddddddddddd',device_id:'dev1',device_name:'EV6 CarrotPilot',trigger:'onroad_60s',
    params_hash:'h1',changed_keys_count:null,has_tmux_log:false,
    branch:'ccnc/map-arch-v2',commit:'111111111',car_name:'HYUNDAI_EV6',ts:nowSec-3600,received_at:nowSec-3599,compressed_bytes:410,
    toggle_values:{CruiseSpeed:100,AutoLaneChange:true,RemovedKey:'old'},
   },
  ];
  const diffs={
   cccccccccccccccccccccccccccccccc:{
    snapshot_id:'cccccccccccccccccccccccccccccccc',base_snapshot_id:'dddddddddddddddddddddddddddddddd',
    added:[{key:'AddedKey',value:42}],
    removed:[{key:'RemovedKey',old_value:'old'}],
    changed:[{key:'CruiseSpeed',old_value:100,new_value:110}],
    unchanged_count:1,
   },
   dddddddddddddddddddddddddddddddd:{
    snapshot_id:'dddddddddddddddddddddddddddddddd',base_snapshot_id:null,
    added:[{key:'AutoLaneChange',value:true},{key:'CruiseSpeed',value:100},{key:'RemovedKey',value:'old'}],
    removed:[],changed:[],unchanged_count:0,
   },
  };
  await page.route('https://rv.test/**',route=>{
   const req=route.request(),url=new URL(req.url()),p=url.pathname;
   if(p==='/api/logs')return route.fulfill({json:{logs:[],max_upload_mb:512,storage_used_bytes:0}});
   if(p==='/api/settings/storage')return route.fulfill({json:{max_bytes:0,policy:'reject_new',used_bytes:0,free_bytes:5000000,reserved_bytes:0}});
   if(p==='/api/settings/archive')return route.fulfill({json:{archive_enabled:false,archive_backend:'smb',archive_mode:'move',archive_allow_local_delete:false,archive_path:'',archive_local_threshold_mb:0,archive_min_age_hours:24,archive_interval_minutes:10,archive_batch:4,archive_nas_max_mb:0,archive_nas_margin_mb:1024,archive_gdrive_folder_name:'Road Viewer',effective_mode:'move',client_configured:false}});
   if(p==='/api/settings/device-network')return route.fulfill({json:{configured_port:18443,active_port:18443,restart_required:false,boot_id:'b1',restarting:false,restart_error:''}});
   if(p==='/api/settings/devices')return route.fulfill({json:{enabled:true,host_port:18443,configuration_error:'',devices}});
   if(p==='/api/diagnostics/events'){
    const kind=url.searchParams.get('kind');
    const filtered=kind?events.filter(e=>e.kind===kind):events;
    return route.fulfill({json:{events:filtered}});
   }
   const evMatch=/^\/api\/diagnostics\/events\/([^/]+)$/.exec(p);
   if(evMatch){
    if(req.method()==='DELETE'){
     assert.equal(req.headers()['x-roadviewer-request'],'1');
     events=events.filter(e=>e.id!==evMatch[1]);
     return route.fulfill({json:{deleted:true}});
    }
    const found=events.find(e=>e.id===evMatch[1]);
    return found?route.fulfill({json:found}):route.fulfill({status:404,json:{error:'not_found'}});
   }
   if(p==='/api/diagnostics/snapshots')return route.fulfill({json:{snapshots}});
   const diffMatch=/^\/api\/diagnostics\/snapshots\/([^/]+)\/diff$/.exec(p);
   if(diffMatch){
    const d=diffs[diffMatch[1]];
    return d?route.fulfill({json:d}):route.fulfill({status:404,json:{error:'not_found'}});
   }
   const snapMatch=/^\/api\/diagnostics\/snapshots\/([^/]+)$/.exec(p);
   if(snapMatch){
    if(req.method()==='DELETE'){
     assert.equal(req.headers()['x-roadviewer-request'],'1');
     snapshots=snapshots.filter(s=>s.id!==snapMatch[1]);
     return route.fulfill({json:{deleted:true}});
    }
    const found=snapshots.find(s=>s.id===snapMatch[1]);
    return found?route.fulfill({json:found}):route.fulfill({status:404,json:{error:'not_found'}});
   }
   const name=p==='/'?'library.html':p.replace('/assets/','');
   return route.fulfill({body:fs.readFileSync('roadviewer/app/web/'+name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'image/svg+xml'});
  });
  page.on('dialog',d=>d.accept());
  await page.goto('https://rv.test/');

  // Top-level tabs stay 5 (regression guard).
  assert.deepEqual(await page.getByRole('tab').allTextContents(),['로그','업로드','저장공간','장치','설정']);

  // 1. Devices list with online heartbeat + Carrot Web button.
  await showTab(page,'devices');
  await page.locator('.device-row').first().waitFor();
  assert.equal(await page.locator('.device-status-dot.is-online').count(),1);
  assert.equal(await page.locator('.device-driving-pill').textContent(),'주행 중');
  const cwLink=page.locator('a.device-carrot-web');
  assert.equal(await cwLink.getAttribute('href'),'api/devices/dev1/carrot-web');
  assert.equal(await cwLink.getAttribute('target'),'_blank');
  assert.equal(await cwLink.getAttribute('rel'),'noopener noreferrer');
  assert(await page.locator('button.device-carrot-web').isDisabled());
  assert.match(await page.locator('.device-row').first().locator('.device-meta').textContent(),/192\.168\.1\.42:7000/);
  // Update progress card + inferred badge + active 2.5s polling -> 15s polling when done.
  assert.equal(await page.locator('.device-row').first().locator('.device-update-state').textContent(),'다운로드 중');
  assert.equal(await page.locator('.device-row').first().locator('.device-update-bar').getAttribute('aria-valuenow'),'45');
  assert.equal(await page.locator('.device-row').nth(1).locator('.device-update-inferred').textContent(),'하트비트로 확인');
  assert.equal(await page.evaluate(()=>window.rvDevicePollIntervalMs()),2500);
  devices[0].update_status={...devices[0].update_status,state:'completed',phase:'stabilize',status:'succeeded',progress_pct:null,active:false,message:'업데이트 완료'};
  await page.waitForFunction(()=>window.rvDevicePollIntervalMs()===15000,{timeout:6000});
  assert.equal(await page.locator('.device-row').first().locator('.device-update-state').textContent(),'업데이트 완료');

  // 2. Diagnostics / Crash sub-tab: list, kind filter, search highlight, wrap, delete.
  await page.locator('#deviceSubNav button[data-device-view=diagnostics]').click();
  await page.locator('#diagEventList .diag-item').first().waitFor();
  assert.equal(await page.locator('#diagEventList .diag-item').count(),2);
  await page.waitForFunction(()=>document.getElementById('diagLogPre').textContent.includes('SIGSEGV'));
  await page.locator('#diagSearch').fill('SIGSEGV');
  assert.equal(await page.locator('#diagLogPre mark').count(),1);
  await page.locator('#diagWrap').check();
  assert(await page.locator('#diagLogPre').evaluate(el=>el.classList.contains('is-wrapped')));
  await page.locator('#diagKindFilters button[data-kind=can_error]').click();
  await page.waitForFunction(()=>document.querySelectorAll('#diagEventList .diag-item').length===1);
  await page.locator('#diagKindFilters button[data-kind=""]').click();
  await page.waitForFunction(()=>document.querySelectorAll('#diagEventList .diag-item').length===2);
  await page.locator('#diagDelete').click();
  await page.waitForFunction(()=>document.querySelectorAll('#diagEventList .diag-item').length===1);

  // 3. Snapshots sub-tab: diff table, full params search, tmux log.
  await page.locator('#deviceSubNav button[data-device-view=snapshots]').click();
  await page.locator('#snapList .diag-item').first().waitFor();
  assert.equal(await page.locator('#snapList .diag-badge.snap-changed').textContent(),'변경 3개');
  await page.locator('#snapDiffView .snapshot-diff-table tbody tr').first().waitFor();
  assert.equal(await page.locator('#snapDiffView .snapshot-diff-table tbody tr').count(),3);
  await page.locator('#snapModeSwitch button[data-snap-mode=full]').click();
  await page.locator('#snapParamFilter').fill('Cruise');
  assert.equal(await page.locator('#snapFullTable tbody tr').count(),1);
  await page.locator('#snapModeSwitch button[data-snap-mode=tmux]').click();
  assert.match(await page.locator('#snapTmuxPre').textContent(),/onroad 60s capture ok/);

  // 4. Mobile 390px layout check across all 3 sub-tabs (no horizontal overflow).
  await page.setViewportSize({width:390,height:844});
  for(const view of ['list','diagnostics','snapshots']){
   await page.locator(`#deviceSubNav button[data-device-view=${view}]`).click();
   await page.waitForTimeout(100);
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`overflow in ${view} at 390px`);
  }

  // 5. Hash deep-link check.
  await page.evaluate(()=>{location.hash='#devices/diagnostics'});
  await page.waitForFunction(()=>!document.getElementById('deviceViewDiagnostics').hidden);

  // 6. Regression: 25+ diagnostics events and 25+ snapshots keep natural card height, zero overlap, and scroll properly.
  await page.setViewportSize({width:1280,height:844});
  events=Array.from({length:25},(_,i)=>({
   id:String(i+1).padStart(32,'a'),
   device_id:'dev1',
   device_name:'EV6 CarrotPilot',
   kind:i%3===0?'process_crash':i%3===1?'can_error':'exception',
   process_name:`card_${i}`,
   pid:50000+i,
   exit_code:-11,
   signal:'SIGSEGV',
   message:i%3===0?null:`Diagnostic event message #${i}`,
   branch:'ccnc-hda1',
   commit:'2fd4a3e00',
   car_name:'HYUNDAI_SONATA_2024',
   ts:nowSec-i*60,
   received_at:nowSec-i*60+1,
   compressed_bytes:300,
   tmux:`[card_${i}] sample log line`,
  }));
  snapshots=Array.from({length:25},(_,i)=>{
   const id=String(i+1).padStart(32,'c');
   diffs[id]={
    snapshot_id:id,
    base_snapshot_id:i<24?String(i+2).padStart(32,'c'):null,
    added:[{key:`Key${i}`,value:i}],
    removed:[],
    changed:[],
    unchanged_count:10,
   };
   return {
    id,
    device_id:'dev1',
    device_name:'EV6 CarrotPilot',
    trigger:'onroad_60s',
    params_hash:`h${i}`,
    changed_keys_count:i===24?null:i%4,
    has_tmux_log:false,
    branch:'ccnc-hda1',
    commit:'2fd4a3e00',
    car_name:'HYUNDAI_SONATA_2024',
    ts:nowSec-i*600,
    received_at:nowSec-i*600+1,
    compressed_bytes:420,
    toggle_values:{CruiseSpeed:100+i},
   };
  });

  async function assertScrollableNonOverlappingList(listSelector,expectedCount){
   await page.waitForFunction(({sel,n})=>document.querySelectorAll(`${sel} .diag-item`).length===n,{sel:listSelector,n:expectedCount});
   const metrics=await page.evaluate(sel=>{
    const list=document.querySelector(sel);
    const items=[...list.querySelectorAll('.diag-item')];
    const rects=items.map(el=>{
     const r=el.getBoundingClientRect();
     const cs=getComputedStyle(el);
     return {
      top:r.top,
      bottom:r.bottom,
      height:r.height,
      scrollHeight:el.scrollHeight,
      clientHeight:el.clientHeight,
      flexShrink:cs.flexShrink,
     };
    });
    const prevScrollTop=list.scrollTop;
    list.scrollTop=300;
    const afterScrollTop=list.scrollTop;
    list.scrollTop=0;
    return {
     count:items.length,
     listClientHeight:list.clientHeight,
     listScrollHeight:list.scrollHeight,
     prevScrollTop,
     afterScrollTop,
     rects,
    };
   },listSelector);
   assert.equal(metrics.count,expectedCount,`${listSelector} item count`);
   assert(metrics.listScrollHeight>metrics.listClientHeight,`${listSelector} should overflow vertically to scroll (${metrics.listScrollHeight} <= ${metrics.listClientHeight})`);
   assert(metrics.afterScrollTop>0,`${listSelector} should be scrollable (scrollTop stayed ${metrics.afterScrollTop})`);
   for(let i=0;i<metrics.rects.length;i++){
    const cur=metrics.rects[i];
    assert.equal(cur.flexShrink,'0',`${listSelector} item[${i}] flexShrink should be 0`);
    assert(cur.height>=60,`${listSelector} item[${i}] height too small (${cur.height}px)`);
    assert(cur.scrollHeight<=cur.clientHeight+1,`${listSelector} item[${i}] content clipped (${cur.scrollHeight} > ${cur.clientHeight})`);
    if(i>0){
     const prev=metrics.rects[i-1];
     assert(cur.top>=prev.bottom-0.5,`${listSelector} item[${i}] overlaps item[${i-1}]: top=${cur.top} < prev.bottom=${prev.bottom}`);
    }
   }
  }

  await page.locator('#diagRefresh').click();
  await assertScrollableNonOverlappingList('#diagEventList',25);

  await page.locator('#deviceSubNav button[data-device-view=snapshots]').click();
  await assertScrollableNonOverlappingList('#snapList',25);

  assert.deepEqual(errors,[]);
  console.log('diagnostics, heartbeat, Carrot Web link, and snapshot diff UI passed');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
