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
   },
   {
    device_id:'dev2',name:'Backup Comma',dongle_id:'dg-bak',registered_at:nowSec-172800,last_seen:null,revoked:false,
    online:false,carrot_web_available:false,heartbeat:null,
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

  assert.deepEqual(errors,[]);
  console.log('diagnostics, heartbeat, Carrot Web link, and snapshot diff UI passed');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
