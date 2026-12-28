'use strict';
(()=>{
 // Chart ink follows the screen mode: read the CSS variables once per theme change.
 let colors=['#57d9b0','#bda0ff','#ffac70','#78c7ff'],ink={grid:'#29394a',text:'#94a5b8'};
 function readChartInk(){const style=getComputedStyle(document.documentElement),read=(name,fallback)=>style.getPropertyValue(name).trim()||fallback;colors=colors.map((color,i)=>read('--chart-'+(i+1),color));ink={grid:read('--chart-grid',ink.grid),text:read('--muted',ink.text)}}
 readChartInk();
 const line=(topic,key,label)=>({topic,key,label});
 const cs=(key,label)=>line('carState',key,label),cc=(key,label)=>line('carControl',key,label),out=(key,label)=>line('carOutput',key,label),ctl=(key,label)=>line('controlsState',key,label);
 const fallback=(primary,secondary)=>({...primary,fallback:secondary});
 const graphs=[
  {id:'speed',title:'속도',unit:'km/h',lines:[cs('speed','실제'),cs('clusterSpeed','계기판'),cs('cruiseSpeed','크루즈')]},
  {id:'leadDistance',title:'앞차 거리',unit:'m',note:'앞차: 주행 상황 탭의 앞차 거리(레이더 또는 비전). TARGET: 영상의 계기판 앞차 거리. 목표 차간: 계획된 차간 거리.',lines:[line('lead','distance','앞차'),line('lead','target','TARGET'),line('lead','gap','목표 차간')]},
  {id:'acceleration',title:'가속도',unit:'m/s²',note:'요청은 자동 가감속 명령, 출력은 차량 제어기가 기록한 최종 명령입니다. 실제 차량 가속도와 구분합니다.',lines:[cs('acceleration','실제'),cc('targetAcceleration','요청'),out('outputAcceleration','출력 기록')]},
  {id:'accelPlan',title:'자동 목표 가속도',unit:'m/s²',lines:[cc('plannedAcceleration','제어 목표'),cc('targetAcceleration','요청 명령')]},
  {id:'jerk',title:'자동 가감속 저크',unit:'m/s³',lines:[cc('jerk','요청')]},
  {id:'rpm',title:'회전수 (RPM)',unit:'RPM',checkZero:true,note:'engineRpm 필드의 기록값입니다. 차량 구현에 따라 엔진 또는 구동계 회전수이며, 필드를 채우지 않는 차량도 있습니다.',lines:[cs('rpm','기록값')]},
  {id:'pedals',title:'운전자 페달 입력량',unit:'%',bounds:[0,100],checkZero:true,note:'운전자 입력입니다. 자동 가감속 명령과 별개이며 브레이크 값은 차량에 따라 압력 등으로 기록됩니다.',lines:[cs('gas','액셀'),cs('brake','브레이크')]},
  {id:'pedalState',title:'운전자 페달 조작 상태',binary:true,note:'운전자가 조작했는지 나타냅니다. 자동 감속·회생제동 명령을 의미하지 않습니다.',lines:[cs('gasPressed','액셀'),cs('brakePressed','브레이크'),cs('regenBraking','회생제동')]},
  {id:'autoPedals',title:'자동 가스·브레이크 출력',unit:'%',bounds:[0,100],checkZero:true,note:'차량에 보내는 출력 기록이며 실제 페달 이동량이 아닙니다. 가속도 명령을 사용하는 차량에서는 이 필드가 0으로 남을 수 있습니다.',lines:[out('outputGas','가스 출력'),out('outputBrake','브레이크 출력')]},
  {id:'accelRequest',title:'자동 가속·감속 요청',binary:true,note:'자동 가감속이 활성화된 동안 가속도 명령의 부호를 표시합니다. 감속 요청이 곧 브레이크 페달 조작이라는 뜻은 아닙니다.',lines:[cc('accelRequested','가속 요청'),cc('decelRequested','감속 요청'),cc('longActive','제어 활성')]},
  {id:'longState',title:'자동 가감속 제어 단계',binary:true,booleanLabels:['아님','해당'],lines:['off','pid','stopping','starting'].map((state,i)=>fallback(cc('long_'+state,['비활성','속도 제어','정지 중','출발 중'][i]),ctl('long_'+state,['비활성','속도 제어','정지 중','출발 중'][i])))},
  {id:'stop',title:'정차·브레이크 홀드',binary:true,lines:[cs('standstill','정차'),cs('parkingBrake','주차브레이크'),cs('brakeHoldActive','브레이크 홀드')]},
  {id:'angle',title:'조향각',unit:'°',checkZero:true,note:'목표는 제어기에 기록된 값이며 모델 경로 자체와 다릅니다. 토크 제어 차량의 목표각도 포함합니다. 출력 기록 지원은 차량마다 다릅니다.',lines:[cs('steeringAngle','실제'),fallback(cc('targetAngle','목표'),ctl('desiredAngle','목표')),out('outputAngle','출력 기록')]},
  {id:'steeringRate',title:'핸들 회전 속도',unit:'°/s',lines:[cs('steeringRate','실제')]},
  {id:'torque',title:'조향 토크',unit:'차량 원시값',lines:[cs('driverTorque','운전자'),cs('epsTorque','EPS')]},
  {id:'command',title:'자동 조향 토크 명령',unit:'정규화 값',checkZero:true,lines:[cc('commandTorque','요청'),out('outputTorque','출력 기록')]},
  {id:'intervention',title:'운전자 조향 개입',binary:true,lines:[cs('steeringPressed','조향 개입')]},
  {id:'curvature',title:'주행 곡률',unit:'1/m',precision:5,checkZero:true,note:'실제 추정 곡률·제어 목표·차량 명령입니다. 각도·토크 방식에서는 곡률 명령을 사용하지 않을 수 있습니다.',lines:[ctl('actualCurvature','실제 추정'),ctl('desiredCurvature','목표'),cc('commandCurvature','요청'),out('outputCurvature','출력 기록')]},
  {id:'lateralAccel',title:'횡가속도 제어',unit:'m/s²',note:'토크 제어기의 실제 추정값과 목표값입니다.',lines:[ctl('actualLateralAccel','실제 추정'),ctl('desiredLateralAccel','목표')]},
  {id:'control',title:'자동 제어 상태',binary:true,lines:[cc('enabled','시스템 켜짐'),cc('latActive','자동 조향'),cc('longActive','자동 가감속')]},
  {id:'ccncVisible',title:'LF · FF · RF 표시 상태',binary:true,booleanLabels:['표시 안 함','표시 중'],note:'로그에 기록된 계기판 차량 표시 명령입니다. 기록이 없거나 오래된 구간은 확인 불가로 표시합니다.',lines:['LF','FF','RF'].map(slot=>line('ccnc',slot+'Visible',slot))},
  {id:'ccncDistance',title:'LF · FF · RF 전방 거리',unit:'m',note:'박스에 적용한 거리 복원값입니다. 필터링된 계기판 명령 기반으로 실제 레이더 원시 거리와 다를 수 있습니다.',lines:['LF','FF','RF'].map(slot=>line('ccnc',slot+'Distance',slot))},
  {id:'ccncLateral',title:'LF · FF · RF 좌우 위치 (LATERAL)',unit:'m',note:'계기판 송신값 LF_LATERAL·FF_LATERAL·RF_LATERAL입니다. 경로·차선 곡률을 복원하기 전 값이며, FF는 −6.4~6.3m 부호 범위로 해석합니다. 박스 위치나 레이더 yRel과 다를 수 있습니다.',lines:['LF','FF','RF'].map(slot=>line('ccncLateral',slot+'Lateral',slot+'_LATERAL'))},
  {id:'ccncYRel',title:'LF · FF · RF 좌우 위치 (yRel)',unit:'m',note:'박스에 적용한 경로·차선 보정 후 좌우 위치입니다. 왼쪽은 양수, 오른쪽은 음수이며 계기판 LATERAL 송신값이나 레이더 원시 좌표와 다를 수 있습니다.',lines:['LF','FF','RF'].map(slot=>line('ccnc',slot+'Lateral',slot+' yRel'))},
  {id:'cruiseState',title:'크루즈 상태',binary:true,note:'차량의 크루즈 상태입니다. 순정 ACC 작동과 openpilot 자동 가감속 활성 여부는 다를 수 있습니다.',lines:[cs('cruiseEnabled','작동'),cs('cruiseAvailable','사용 가능'),cc('longActive','자동 가감속')]},
 ];
 const defaultGraphs=[...graphs];
 const key='roadviewer-vehicle-graphs',tabKey='roadviewer-analysis-tab',orderKey='roadviewer-graph-order',addedKey='roadviewer-graphs-added';
 const ADDED_GRAPHS=['leadDistance'];
 let selected=new Set(['speed','leadDistance','acceleration','pedals','angle','intervention','control']),tab='road';
 try{const saved=JSON.parse(localStorage.getItem(key));if(Array.isArray(saved)){selected=new Set(saved.filter(id=>graphs.some(g=>g.id===id)));
  // A graph added after the selection was saved is turned on once, so it shows up without a trip to 그래프 선택.
  const offered=JSON.parse(localStorage.getItem(addedKey)||'[]'),fresh=ADDED_GRAPHS.filter(id=>!offered.includes(id));
  if(fresh.length){fresh.forEach(id=>selected.add(id));localStorage.setItem(key,JSON.stringify([...selected]));localStorage.setItem(addedKey,JSON.stringify(ADDED_GRAPHS))}}
  else localStorage.setItem(addedKey,JSON.stringify(ADDED_GRAPHS));const savedTab=localStorage.getItem(tabKey);if(['road','map','lanes','live','telemetry','bookmarks'].includes(savedTab))tab=savedTab}catch{}
 try{const saved=JSON.parse(localStorage.getItem(orderKey));if(Array.isArray(saved)){const order=[...new Set(saved.filter(id=>graphs.some(g=>g.id===id))),...graphs.map(g=>g.id).filter(id=>!saved.includes(id))];graphs.sort((a,b)=>order.indexOf(a.id)-order.indexOf(b.id))}}catch{}
 const roadTab=$('roadTab'),telemetryTab=$('telemetryTab'),view=$('telemetryView'),scroll=$('telemetryGraphs'),status=$('telemetryStatus');
 let payload=null,loadedKey=null,loadingKey=null,failedKey=null,requestId=0,span=null,start=0,gesture=null;
 const cards=new Map(),seriesCache=new Map();
 const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
 let zoomMotion=null,zoomFrame=0;
 function stopZoom(){cancelAnimationFrame(zoomFrame);zoomFrame=0;zoomMotion=null}
 const summaries=[['속도',cs('speed'),'km/h'],['가속도',cs('acceleration'),'m/s²'],['조향각',cs('steeringAngle'),'°'],['조향 개입',cs('steeringPressed'),'']].map(([label,series,unit])=>{
  const cell=document.createElement('div'),name=document.createElement('span'),value=document.createElement('strong');name.textContent=label;value.textContent='—';cell.append(name,value);$('telemetrySummary').append(cell);return {series,unit,value};
 });
 function lowerBound(times,value){let a=0,b=times.length;while(a<b){const m=(a+b)>>1;if(times[m]<value)a=m+1;else b=m}return a}
 function series(source){
  const cacheKey=source.topic+'.'+source.key;if(seriesCache.has(cacheKey))return seriesCache.get(cacheKey);
  const stream=payload?.streams?.[source.topic];let result={times:stream?.times||[],values:stream?.values?.[source.key]||[]};
  if(source.topic==='ccncLateral'){
   const frames=data?.frames||[],slot=source.key.replace(/Lateral$/,'');
   // displayY preserves the command before path/lane restoration. Undo only the slot sign convention.
   result={times:frames.map(frame=>frame.t),values:frames.map(frame=>{
    const target=frame.valid?frame.ccncTargets?.find(target=>target.slot===slot):null;
    return Number.isFinite(target?.displayY)?Math.round(target.displayY*(slot==='LF'?-1:1)*10)/10:null;
   })};
  }
  if(source.topic==='lead'){
   // From the replay frames, like the road panel: no telemetry topic records these.
   const road=frame=>[1,3].includes(frame.ccncRoad?.target)&&frame.ccncRoad.distance>0&&frame.ccncRoad.distance<204.6?frame.ccncRoad.distance:null;
   const pick={distance:frame=>frame.selected?.x,target:road,gap:frame=>frame.gapTarget>0?frame.gapTarget:null}[source.key],frames=data?.frames||[];
   result={times:frames.map(frame=>frame.t),values:frames.map(frame=>{const value=frame.valid?pick(frame):null;return Number.isFinite(value)?Math.round(value*10)/10:null})};
  }
  if(payload&&source.topic==='liveLead'){
   const frames=data?.frames||[],times=frames.map(frame=>frame.t),leads=frames.map(frame=>frame.valid?leadOf(frame):null);
   // Build all four series together so distance, speed and slope use the same lead.
   seriesCache.set('liveLead.present',{times,values:frames.map((frame,i)=>frame.valid?!!leads[i]:null)});
   seriesCache.set('liveLead.distance',{times,values:leads.map(lead=>lead?.x??null)});
   seriesCache.set('liveLead.speed',{times,values:leads.map(lead=>Number.isFinite(lead?.speed)?Math.max(0,lead.speed*3.6):null)});
   seriesCache.set('liveLead.accel',{times,values:leadAcceleration(times,leads)});
   return seriesCache.get(cacheKey);
  }
  if(source.fallback&&!result.values.some(valid))result=series(source.fallback);
  if(payload)seriesCache.set(cacheKey,result);return result;
 }
 // The car ahead for the live tab: the radarState lead, else a model lead likely enough to be real (the model always
 // lists one). `id` names the source of the speed, so that two cars or two sensors are never differentiated together.
 function leadOf(frame){
  const {selected,egoSpeedKph:ego}=frame,model=frame.leads?.[0];
  if(Number.isFinite(selected?.x)){
   const speed=Number.isFinite(selected.vRel)&&Number.isFinite(ego)?ego/3.6+selected.vRel:null;
   return {x:selected.x,speed,id:'selected:'+selected.trackId};
  }
  if(!(model?.p>=.5)||!Number.isFinite(model.x))return null;
  return {x:model.x,speed:Number.isFinite(model.speedKph)?model.speedKph/3.6:null,id:'model'};
 }
 // Lead acceleration: the least-squares slope of its speed over ±0.3 s of one uninterrupted track. A track needs 0.25 s
 // of history first, so a switch to another car reads as unknown and not as a spike.
 function leadAcceleration(times,leads){
  const starts=[];
  leads.forEach((lead,i)=>{
   const before=leads[i-1],dt=times[i]-times[i-1];
   // Without a track id only a jump no car could make tells two cars apart (80 m/s closing, 60 m/s²).
   const same=lead&&before&&lead.id===before.id&&dt>0&&dt<(payload?.maxGap||.15)&&lead.speed!==null&&before.speed!==null&&
    Math.abs(lead.x-before.x)<=80*dt&&Math.abs(lead.speed-before.speed)<=60*dt;
   starts.push(same?starts[i-1]:i);
  });
  return leads.map((lead,i)=>{
   if(!lead||times[i]-times[starts[i]]<.25-1e-6)return null;
   let from=i,to=i;
   while(from>starts[i]&&times[i]-times[from-1]<=.3+1e-6)from--;
   while(starts[to+1]===starts[i]&&times[to+1]-times[i]<=.3+1e-6)to++;
   let n=0,st=0,sv=0,stt=0,stv=0;
   for(let k=from;k<=to;k++){const dt=times[k]-times[i],v=leads[k].speed;n++;st+=dt;sv+=v;stt+=dt*dt;stv+=dt*v}
   const spread=n*stt-st*st;
   return n>=3&&spread>0?(n*stv-st*sv)/spread:null;
  });
 }
 const valid=value=>typeof value==='boolean'||Number.isFinite(value);
 const initialPreviewTimes=new Set();
 function currentSample(source){
  const {times,values}=series(source);
  // Match the road panel's start tolerance without filling missing samples inside the log.
  if(t<times[0])return times[0]-t<=LOG_EDGE_TOLERANCE+1e-6&&valid(values[0])?values[0]:null;
  if(t>times.at(-1))return recordingEndAvailable(times.at(-1),sampleEndTolerance(times))&&valid(values.at(-1))?values.at(-1):null;
  let i=lowerBound(times,t);if(times[i]!==t)i--;
  return i>=0&&t-times[i]<(payload?.maxGap||.15)&&valid(values[i])?values[i]:null;
 }
 function current(source){
  const value=currentSample(source);
  if(value!==null||playing||t>1e-6)return value;
  const {times,values}=series(source),first=values.findIndex(valid);
  // Preview only the leading valid sample near zero, never an interior gap or a later control activation.
  if(first<0||times[first]<=t||times[first]>.25+1e-6||times[first]>data.duration)return null;
  initialPreviewTimes.add(times[first]);return values[first];
 }
 function format(value,unit='',precision=2){return value===null?'—':typeof value==='boolean'?(value?'켜짐':'꺼짐'):value.toFixed(precision)+(unit?' '+unit:'')}
 // A missing activation sample is unknown. Only an explicit false means control is off.
 const OFF=Symbol('off');
 function readLive(){
  const car=k=>current(cs(k)),control=k=>current(cc(k)),state=k=>current(ctl(k));
  const lat=control('latActive'),long=control('longActive');
  const active=(flag,value)=>flag===true?value:flag===false?OFF:null;
  const speed=car('speed'),lead=k=>current(line('liveLead',k));
  function lateral(kind){
   const value=state(kind+'LateralAccel');
   if(value!==null)return value;
   const curvature=state(kind+'Curvature');
   return curvature===null||speed===null?null:curvature*(speed/3.6)**2;
  }
  function pedal(key){
   const pressed=car(key+'Pressed'),amount=car(key);
   return {pressed,percent:pressed===true&&amount>0?amount:null};
  }
  const command=active(long,control('targetAcceleration'));
  function request(key){
   const requested=control(key+'Requested');
   if(long!==true)return command;
   return requested===true&&command!==null?Math.abs(command):requested===false?0:null;
  }
  return {
   angle:car('steeringAngle'),targetAngle:active(lat,control('targetAngle')??state('desiredAngle')),
   lateral:lateral('actual'),targetLateral:active(lat,lateral('desired')),
   torque:active(lat,current(out('outputTorque'))),targetTorque:active(lat,control('commandTorque')),
   driver:car('steeringPressed'),gas:pedal('gas'),brake:pedal('brake'),accel:request('accel'),decel:request('decel'),
   plan:active(long,control('plannedAcceleration')),command,output:active(long,current(out('outputAcceleration'))),actual:car('acceleration'),
   egoSpeed:speed,leadSpeed:lead('speed'),leadPresent:lead('present'),leadDistance:lead('distance'),leadAccel:lead('accel')
  };
 }
 const liveStatus=$('liveStatus'),retryLive=$('retryLive');
 const live=Object.fromEntries([...$('liveView').querySelectorAll('[data-live]')].map(el=>[el.dataset.live,el]));
 const missing=value=>value===OFF?'꺼짐':'—';
 function directed(value,precision,unit,scale=1){
  if(!Number.isFinite(value))return missing(value);
  const magnitude=Math.abs(value*scale).toFixed(precision);
  return (Number(magnitude)===0?'':value*scale>0?'좌 ':'우 ')+magnitude+unit;
 }
 const clampLive=value=>Number.isFinite(value)?Math.max(-1,Math.min(1,value)):0;
 function transformLive(name,transform){
  const el=live[name];
  if(el.style.transform!==transform)el.style.transform=transform;
 }
 // Gauge position from -1 (full left or down) to 1 (full right or up). Curvature is positive to the right, angle and
 // torque to the left. Compressed scales let corrections of a few degrees or tenths of m/s² still move the bar.
 const compress=(value,full,power)=>Math.sign(value)*Math.min(1,(Math.abs(value)/full)**power);
 const speedPosition=value=>Math.min(1,Math.max(0,value)/140);
 const accelPosition=value=>compress(value,4,.7);
 const anglePosition=value=>-compress(value,90,.6);
 const liveGauges=[
  ['angle','targetAngle',anglePosition],
  ['lateral','targetLateral',value=>clampLive(value/3)],
  ['torque','targetTorque',value=>-clampLive(value)],
  ['actual','command',accelPosition],
  ['leadAccel',null,accelPosition],
  ['leadSpeed',null,speedPosition],
  ['egoSpeed',null,speedPosition],
  ['leadDistance',null,value=>compress(Math.max(0,value),100,.6)]
 ];
 function marker(name,value,position,axis){
  const show=Number.isFinite(value),visibility=show?'visible':'hidden';
  if(live[name].style.visibility!==visibility)live[name].style.visibility=visibility;
  if(!show)return;
  const x=position(value);
  transformLive(name,axis==='arc'?'rotate('+90*x+'deg)':axis==='Y'?'translateY('+(-50*x)+'cqh)':'translateX('+50*x+'cqw)');
 }
 function gauge([actual,target,position],v){
  transformLive(actual+'Bar','scaleX('+(Number.isFinite(v[actual])?position(v[actual]):0)+')');
  if(target)marker(target+'Tick',v[target],position,'X');
 }
 let liveAt=-Infinity;
 function renderLive(lazy){
  if(tab!=='live'||!analysisOnScreen)return;
  initialPreviewTimes.clear();
  const v=readLive();
  transformLive('wheel','rotate('+(-v.angle)+'deg)');
  const opacity=v.angle===null?'0.3':'1';
  if(live.wheel.style.opacity!==opacity)live.wheel.style.opacity=opacity;
  marker('arc',v.angle,anglePosition,'arc');
  marker('aimArc',v.targetAngle,anglePosition,'arc');
  marker('actualSlider',v.actual,accelPosition,'Y');
  marker('commandSlider',v.command,accelPosition,'Y');
  for(const spec of liveGauges)gauge(spec,v);
  for(const key of ['gas','brake'])transformLive(key+'Bar','scaleX('+clampLive(v[key].percent/100)+')');
  for(const key of ['accel','decel']){
   const scale=Number.isFinite(v[key])?clampLive(v[key]/4):0;
   transformLive(key+'Bar','scaleX('+scale+')');
  }
  // The closer the car ahead, the stronger the bar: full strength at 0 m, 40% from 100 m.
  const strength=(1-.6*Math.min(1,Math.max(0,v.leadDistance??100)/100)).toFixed(2);
  if(live.leadDistanceBar.style.opacity!==strength)live.leadDistanceBar.style.opacity=strength;
  const now=performance.now();
  if(lazy===true&&now-liveAt<100)return;
  liveAt=now;
  for(const key of ['angle','targetAngle'])setTextIfChanged(live[key],directed(v[key],1,'°'));
  setTextIfChanged(live.lateral,directed(v.lateral,2,' m/s²',-1));
  setTextIfChanged(live.targetLateral,directed(v.targetLateral,2,'',-1));
  for(const key of ['torque','targetTorque'])setTextIfChanged(live[key],directed(v[key],0,'%',100));
  setTextIfChanged(live.driver,'운전자 조향 '+(v.driver===null?'—':v.driver?'개입':'없음'));
  live.driver.classList.toggle('intervening',v.driver===true);
  for(const key of ['gas','brake']){
   const {pressed,percent}=v[key];
   setTextIfChanged(live[key],pressed===null?'—':!pressed?'뗌':percent===null?'밟음':'밟음 '+percent.toFixed(0)+'%');
  }
  for(const key of ['leadSpeed','egoSpeed'])setTextIfChanged(live[key],format(v[key],'km/h',1));
  setTextIfChanged(live.leadDistance,v.leadDistance!==null?v.leadDistance.toFixed(1)+' m':v.leadPresent===false?'앞차 없음':'—');
  for(const key of ['accel','decel','plan','command','output','actual','leadAccel']){
   const value=v[key];
   if(!Number.isFinite(value)){setTextIfChanged(live[key],missing(value));continue}
   const magnitude=Math.abs(value).toFixed(key==='leadAccel'?1:2);
   const sign=Number(magnitude)===0||key==='accel'||key==='decel'?'':value>0?'+':'-';
   setTextIfChanged(live[key],sign+magnitude+(key==='actual'||key==='leadAccel'?' m/s²':''));
  }
  const empty=payload&&!Object.keys(payload.streams).length;
  const message=empty?'기록된 차량 정보가 없습니다.':initialPreviewTimes.size?'시작 데이터 미리보기 · 첫 유효값':'';
  setTextIfChanged(liveStatus,payload?message:status.textContent);
  const hideRetry=payload?!empty:$('retryTelemetry').hidden;
  if(retryLive.hidden!==hideRetry)retryLive.hidden=hideRetry;
 }
 window.renderLivePanel=renderLive;
 async function load(){
  // Loaded once the replay is playable, whatever the tab: the event track under the video needs it too.
  if(!data)return;
  const version=data.key||location.pathname;
  if(loadedKey===version||loadingKey===version||failedKey===version)return;
  stopZoom();loadedKey=null;payload=null;seriesCache.clear();loadingKey=version;status.textContent='차량 정보를 불러오는 중…';$('retryTelemetry').hidden=true;renderLive();
  const ticket=++requestId,controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),30000);
  try{
   const id=location.pathname.split('/').filter(Boolean).at(-1),r=await fetch(replayUrl('../../api/logs/'+encodeURIComponent(id)+'/telemetry?v='+encodeURIComponent(version)),{cache:'no-cache',signal:controller.signal});
   if(!r.ok){let message='차량 정보를 불러오지 못했습니다.';try{message=(await r.json()).error||message}catch{}throw Error(message)}
   const result=await readReplayJson(r);if(!result.streams||!Number.isFinite(result.duration))throw Error('차량 정보 형식이 올바르지 않습니다. 로그 목록에서 제거 후 변환해 주세요.');
   if(ticket!==requestId)return;
   payload=result;seriesCache.clear();loadedKey=version;failedKey=null;span=null;start=0;status.textContent='';
   // The overlay reads the control state from it: redraw the paused picture too (chevrons on the opening frame).
   for(const card of cards.values())card.cache='';renderEvents();render();
  }catch(e){if(ticket===requestId){failedKey=version;renderEvents();status.textContent=controller.signal.aborted?'차량 정보 응답이 지연되었습니다. 다시 불러오기를 눌러 주세요.':e.message;$('retryTelemetry').hidden=false}}
  finally{clearTimeout(timeout);if(ticket===requestId){loadingKey=null;update();renderLive()}}
 }
 // Only the selected-tab highlight moves; panel contents switch immediately.
 const panes={road:[roadTab,$('roadView')],map:[$('mapTab'),$('mapView')],lanes:[$('laneTab'),$('laneView')],live:[$('liveTab'),$('liveView')],telemetry:[telemetryTab,view],bookmarks:[$('bookmarkTab'),$('bookmarkView')]},order=Object.keys(panes);
 const tabs=roadTab.parentElement,indicator=document.createElement('span');indicator.className='tab-indicator';indicator.setAttribute('aria-hidden','true');
 tabs.prepend(indicator);tabs.classList.add('has-indicator');
 function placeIndicator(){const selected=panes[tab][0];tabs.style.setProperty('--tab-x',selected.offsetLeft+'px');tabs.style.setProperty('--tab-width',selected.offsetWidth+'px');indicator.style.height=selected.offsetHeight+'px';indicator.style.top=selected.offsetTop+'px'}
 {const watch=new ResizeObserver(placeIndicator);watch.observe(tabs);for(const [button] of Object.values(panes))watch.observe(button)} // the 지도 tab appears later and narrows the others
 function selectTab(next,save=true){
  stopZoom();tab=panes[next]&&!panes[next][0].hidden?next:'road';
  for(const [name,[button,pane]] of Object.entries(panes)){const show=name===tab;pane.hidden=!show;button.setAttribute('aria-selected',String(show));button.tabIndex=show?0:-1}
  if(save)try{localStorage.setItem(tabKey,tab)}catch{}
  if(tab!=='telemetry'&&page)page.style.paddingBottom='';  // the room fitView set for the graphs
  placeIndicator();measured=false;void load();render();
  window.dispatchEvent(new CustomEvent('rv:analysistab',{detail:tab}));
 }
 window.selectAnalysisTab=selectTab;
 for(const [name,[button]] of Object.entries(panes)){
  button.onclick=()=>selectTab(name);
 }
 // Event track under the video: green while the system is on, orange where the driver took over (steering, or
 // gas/brake while on) or where the system switched off. Computed from the loaded vehicle data of this segment.
 // Longitudinal control (자동 가감속) for the video overlay: {on, at}, `at` being when it last switched to that state (null:
 // that state since the data begins), or null while the vehicle data is not loaded or has no sample near that time.
 // Before the first sample: the first one when it is within the start tolerance (as the panel previews it).
 const controlSwitches=new WeakMap();
 window.rvControlState=time=>{
  if(!payload)return null;const s=series(cc('longActive'));if(!s.times.length)return null;
  const on=j=>s.values[j]===true,i=lowerBound(s.times,time+1e-9)-1;
  if(i<0)return s.times[0]-time<=.25+1e-6&&typeof s.values[0]==='boolean'?{on:on(0),at:null}:null;
  if(time-s.times[i]>=(payload.maxGap||.15)*2)return null;
  let switches=controlSwitches.get(s);
  if(!switches){switches=[];for(let k=1;k<s.times.length;k++)if(on(k)!==on(k-1))switches.push(s.times[k]);controlSwitches.set(s,switches)}
  const k=lowerBound(switches,time+1e-9)-1;
  return {on:on(i),at:k>=0?switches[k]:null};
 };
 function renderEvents(){
  const track=$('eventTrack'),duration=data?.duration;track.replaceChildren();
  const fcwEvents=Array.isArray(data?.fcwEvents)?data.fcwEvents:[];
  const appendFcw=()=>{
   if(!(duration>0))return;
   for(const ev of fcwEvents){
    const a=Math.max(0,Math.min(duration,ev.start)),b=Math.max(a,Math.min(duration,ev.end));
    const span=document.createElement('span');span.className='event-fcw';span.style.left=a/duration*100+'%';span.style.width=(b-a)/duration*100+'%';track.append(span);
   }
  };
  if(!payload||!(duration>0)){appendFcw();track.title=failedKey?'차량 정보를 불러오지 못해 자동 제어 구간을 표시할 수 없습니다.':'자동 제어와 운전자 개입 구간';track.setAttribute('aria-label',track.title);return}
  const gap=payload.maxGap||.15,raw={engaged:[],takeover:[]};
  const enabled=series(cc('enabled')),until=(times,i)=>Math.min(times[i]+gap,times[i+1]??Infinity);
  const enabledAt=time=>{const i=lowerBound(enabled.times,time+1e-9)-1;return i>=0&&time-enabled.times[i]<gap&&enabled.values[i]===true};
  enabled.times.forEach((time,i)=>{
   if(enabled.values[i]===true)raw.engaged.push([time,until(enabled.times,i)]);
   if(i>0&&enabled.values[i-1]===true&&enabled.values[i]===false&&time-enabled.times[i-1]<=gap*2)raw.takeover.push([time-.2,time+.2]);
  });
  for(const [source,whileOn] of [[cs('steeringPressed'),false],[cs('gasPressed'),true],[cs('brakePressed'),true]]){const s=series(source);s.times.forEach((time,i)=>{if(s.values[i]===true&&(!whileOn||enabledAt(time)))raw.takeover.push([time,until(s.times,i)])})}
  const merged={};
  for(const [kind,list] of Object.entries(raw)){
   const runs=[];for(const [a,b] of list.map(([a,b])=>[Math.max(0,a),Math.min(duration,b)]).filter(([a,b])=>b>a).sort((x,y)=>x[0]-y[0])){const prev=runs.at(-1);if(prev&&a-prev[1]<=gap)prev[1]=Math.max(prev[1],b);else runs.push([a,b])}
   merged[kind]=runs;
   for(const [a,b] of runs){const span=document.createElement('span');span.className='event-'+kind;span.style.left=a/duration*100+'%';span.style.width=(b-a)/duration*100+'%';track.append(span)}
  }
  appendFcw();
  const on=merged.engaged.reduce((sum,[a,b])=>sum+b-a,0)/duration;
  const base=merged.engaged.length||merged.takeover.length?`자동 제어 ${Math.round(on*100)}% · 운전자 개입 ${merged.takeover.length}회`:'이 구간에 자동 제어 기록 없음';
  const label=fcwEvents.length?`${base} · FCW ${fcwEvents.length}회`:base;
  track.title=label;track.setAttribute('aria-label',label);
 }
 function domain(){const duration=Math.max(.001,data?.duration||payload?.duration||1),width=Math.min(span??duration,duration);start=Math.max(0,Math.min(start,duration-width));return [start,start+width]}
 function seekFrom(event,canvas,range){const r=canvas.getBoundingClientRect(),left=48,right=Math.max(left+1,r.width-8),fraction=Math.max(0,Math.min(1,(event.clientX-r.left-left)/(right-left)));setTime(range[0]+fraction*(range[1]-range[0]));last=performance.now()}
 function installSeeking(canvas){
  canvas.addEventListener('pointerdown',e=>{if(!payload||e.button!==0)return;stopZoom();gesture={canvas,id:e.pointerId,x:e.clientX,y:e.clientY,range:domain(),horizontal:false,touch:e.pointerType==='touch'};canvas.setPointerCapture(e.pointerId);if(!gesture.touch)seekFrom(e,canvas,gesture.range)});
  canvas.addEventListener('pointermove',e=>{if(!gesture||gesture.canvas!==canvas||gesture.id!==e.pointerId)return;const dx=Math.abs(e.clientX-gesture.x),dy=Math.abs(e.clientY-gesture.y);if(dx>6&&dx>dy)gesture.horizontal=true;if(!gesture.touch||gesture.horizontal)seekFrom(e,canvas,gesture.range)});
  canvas.addEventListener('pointerup',e=>{if(!gesture||gesture.id!==e.pointerId)return;const g=gesture;gesture=null;if(!g.touch||g.horizontal||Math.hypot(e.clientX-g.x,e.clientY-g.y)<6)seekFrom(e,canvas,g.range);if(canvas.hasPointerCapture(e.pointerId))canvas.releasePointerCapture(e.pointerId);update()});
  canvas.addEventListener('pointercancel',()=>{gesture=null;update()});canvas.addEventListener('lostpointercapture',()=>{if(gesture?.canvas===canvas){gesture=null;update()}});
 }
 function rebuild(){
  scroll.replaceChildren();cards.clear();cardWatch.disconnect();measured=false;
  for(const graph of graphs.filter(g=>selected.has(g.id))){
   const card=document.createElement('section');card.className='telemetry-chart';card.dataset.graph=graph.id;
   const title=document.createElement('h3');title.textContent=graph.title+(graph.unit?' · '+graph.unit:'');
   const legend=document.createElement('div');legend.className='telemetry-legend';const labels=graph.lines.map((s,i)=>{const label=document.createElement('span');label.style.color=`var(--chart-${i%colors.length+1})`;legend.append(label);return label});
   const plot=document.createElement('div');plot.className='telemetry-plot';const canvas=document.createElement('canvas');canvas.setAttribute('role','img');canvas.setAttribute('aria-label',graph.title+' 시간축 그래프. 클릭해서 재생 위치 이동');
   const cursor=document.createElement('div');cursor.className='telemetry-cursor';cursor.setAttribute('aria-hidden','true');plot.append(canvas,cursor);const note=document.createElement('p');note.className='telemetry-source-note';note.hidden=true;
   // One line under the chart; a tap shows the rest.
   note.onclick=()=>{note.classList.toggle('expanded')};card.append(title,legend,plot,note);scroll.append(card);cards.set(graph.id,{graph,card,plot,canvas,cursor,labels,note,noteKey:null,cache:''});installSeeking(canvas);cardWatch.observe(card);
  }
  if(!selected.size){const empty=document.createElement('p');empty.textContent='선택된 그래프가 없습니다. 그래프 선택에서 항목을 켜 주세요.';scroll.append(empty)}
  // How to use the charts goes after the last one, so it takes no room from them.
  else scroll.append(footNote);
  update();
 }
 function draw(card,range,width){
  const {canvas,graph}=card,h=plotHeight,dpr=devicePixelRatio||1;canvas.width=Math.round(width*dpr);canvas.height=Math.round(h*dpr);
  const c=canvas.getContext('2d');c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,width,h);
  const left=48,right=Math.max(left+1,width-8),top=8,bottom=h-22,X=time=>left+(time-range[0])/(range[1]-range[0])*(right-left);
  const sets=graph.lines.map(s=>{const row=series(s);return {...row,begin:Math.max(0,lowerBound(row.times,range[0])-1),end:Math.min(row.times.length,lowerBound(row.times,range[1])+1)}});
  let low=0,high=0,hasData=false;
  const gap=payload?.maxGap||.15;
  for(const s of sets)for(let i=s.begin;i<s.end;i++)if(valid(s.values[i])&&s.times[i]<=range[1]&&s.times[i]+gap>=range[0]){hasData=true;if(!graph.binary){low=Math.min(low,s.values[i]);high=Math.max(high,s.values[i])}}
  if(graph.bounds)[low,high]=graph.bounds;else{const pad=Math.max((high-low)*.08,graph.precision?10**(-graph.precision):.1);low-=pad;high+=pad}
  const Y=value=>bottom-(value-low)/(high-low)*(bottom-top);
  c.font='10px "Pretendard Variable", system-ui';c.lineWidth=1;c.strokeStyle=ink.grid;c.fillStyle=ink.text;
  for(let i=0;i<=4;i++){const x=left+(right-left)*i/4;c.beginPath();c.moveTo(x,top);c.lineTo(x,bottom);c.stroke();c.textAlign=i===0?'left':i===4?'right':'center';c.fillText((range[0]+(range[1]-range[0])*i/4).toFixed(1)+'s',x,h-6)}
  if(!graph.binary)for(let i=0;i<=2;i++){const value=low+(high-low)*i/2,y=Y(value);c.beginPath();c.moveTo(left,y);c.lineTo(right,y);c.stroke();c.textAlign='right';c.fillText(graph.precision?value.toFixed(graph.precision):Math.abs(value)>=100?value.toFixed(0):value.toFixed(1),left-5,y+3)}
  c.save();c.beginPath();c.rect(left,top,right-left,bottom-top);c.clip();
  sets.forEach((s,j)=>{
   const color=colors[j%colors.length];c.strokeStyle=color;c.fillStyle=color;c.lineWidth=1.5;
   if(graph.binary){
    const band=(bottom-top)/sets.length,y=top+j*band+3;
    for(let i=s.begin;i<s.end;i++){if(typeof s.values[i]!=='boolean')continue;const end=Math.min(s.times[i]+gap,s.times[i+1]??s.times[i]+gap,range[1]);if(end<range[0])continue;const x=X(Math.max(range[0],s.times[i])),w=Math.max(s.values[i]?1:0,X(end)-x);c.globalAlpha=s.values[i]?1:.14;c.fillRect(x,y,w,Math.max(4,band-6))}c.globalAlpha=1;
   }else{
    // Retain every original sample and reuse paths while the displayed range stays unchanged.
    c.beginPath();let connected=false,previous=null;
    for(let i=s.begin;i<s.end;i++){const value=s.values[i],time=s.times[i];if(!Number.isFinite(value)){connected=false;previous=null;continue}const x=X(time),y=Y(value);if(connected&&time-previous<=gap)c.lineTo(x,y);else{c.moveTo(x,y);c.fillRect(x-.8,y-.8,1.6,1.6)}connected=true;previous=time}c.stroke();
   }
  });c.restore();
  if(!hasData){c.fillStyle=ink.text;c.textAlign='center';c.fillText('이 구간에 기록된 값 없음',(left+right)/2,(top+bottom)/2+3)}
 }
 function update(){
  if(data&&loadedKey!==(data.key||location.pathname)&&(tab==='telemetry'||!loading)){void load();if(tab==='telemetry')return}
  if(tab!=='telemetry'||!analysisOnScreen)return;  // app.js draws again when the panel comes back on screen
  initialPreviewTimes.clear();
  for(const summary of summaries){const value=current(summary.series);setTextIfChanged(summary.value,summary.series.key==='steeringPressed'?(value===null?'확인 불가':value?'개입':'없음'):format(value,summary.unit))}
  if(!payload)return;
  if(zoomMotion){
   const {from,target,began}=zoomMotion,duration=Math.max(.001,data.duration),width=target??duration;
   const progress=reducedMotion.matches?1:Math.min(1,Math.max(0,(performance.now()-began)/240)),ease=1-(1-progress)**3;
   const left=target===null?0:Math.max(0,Math.min(t-width/2,duration-width));
   span=(from[1]-from[0])+(width-(from[1]-from[0]))*ease;start=from[0]+(left-from[0])*ease;
   if(progress===1){span=target;stopZoom()}
   else if(!zoomFrame)zoomFrame=requestAnimationFrame(()=>{zoomFrame=0;update()});
  }
  let range=domain();
  if(!zoomMotion&&!gesture&&(span!==null||t<range[0]||t>range[1])){start=t-(range[1]-range[0])/2;range=domain()}
  setTextIfChanged($('graphTime'),clock(t)+' · '+range[0].toFixed(1)+'–'+range[1].toFixed(1)+'s');
  // The cards' widths and which of them are in view are measured after a resize or a scroll, not on every frame.
  if(!measured){
   measured=true;fitView();const bounds=scroll.getBoundingClientRect();
   for(const card of cards.values()){const r=card.canvas.getBoundingClientRect();card.width=r.width;card.inView=!(r.bottom<bounds.top||r.top>bounds.bottom||r.width<1)}
  }
  for(const card of cards.values()){
   card.graph.lines.forEach((s,i)=>{const value=current(s),states=card.graph.booleanLabels;setTextIfChanged(card.labels[i],s.label+': '+(states&&typeof value==='boolean'?states[Number(value)]:format(value,'',card.graph.precision||2)))});
   if(card.noteKey!==loadedKey){
    const missing=[],zero=[];
    for(const source of card.graph.lines){const samples=series(source).values.filter(valid);if(!samples.length)missing.push(source.label);else if(card.graph.checkZero&&samples.every(value=>value===0))zero.push(source.label)}
    card.note.textContent=[card.graph.note,missing.length?missing.join('·')+': 이 로그에 유효한 기록 없음':null,zero.length?zero.join('·')+': 기록값이 모두 0입니다. 실제 0인지 미기록 기본값인지 구분할 수 없습니다.':null].filter(Boolean).join(' ');card.note.hidden=!card.note.textContent;card.note.title=card.note.textContent;card.noteKey=loadedKey;measured=false;
   }
   if(!card.inView)continue;
   const width=card.width,cache=[width,devicePixelRatio,range[0],range[1]].join(':');if(cache!==card.cache){draw(card,range,width);card.cache=cache}
   const hidden=t<range[0]||t>range[1],transform=`translateX(${(48+(t-range[0])/(range[1]-range[0])*Math.max(1,width-56)).toFixed(2)}px)`;
   if(card.cursor.hidden!==hidden)card.cursor.hidden=hidden;if(card.cursorAt!==transform){card.cursorAt=transform;card.cursor.style.transform=transform}
  }
  const preview=[...initialPreviewTimes];
  put(status,preview.length?'시작 데이터 미리보기 · '+Math.min(...preview).toFixed(3)+(preview.length>1?'–'+Math.max(...preview).toFixed(3):'')+'초의 첫 유효값':'');
 }
 const put=(element,text)=>{if(element.textContent!==text)element.textContent=text};
 let measured=false,remeasureFrame=0,plotHeight=110;
 const footNote=view.querySelector('.telemetry-note'),page=view.closest('main');
 // The tab fills the room the replay page leaves it, down to the floating playback bar (never under it). Beside the
 // video it starts where the panel starts. Stacked under the video it starts under the tabs, and when that leaves too
 // little room for a chart (short phones) it is sized for the page scrolled to its end instead: the video collapsed to
 // its sticky size (as scrolling always does there) and the tabs still in view. Either way the page then ends exactly
 // where the bar needs it, so the end of the page is where the view meets the bar: the room the page keeps below its
 // content for the full transport bar would otherwise stay empty once the bar folds into one row.
 // Charts then share the list's height: taller when few are chosen, never shorter than 110 px (more scroll instead).
 const MIN_GRAPHS=150;
 function fitView(){
  const stage=document.querySelector('.replay-page .camera-panel'),bar=document.querySelector('.replay-page .playback');
  if(stage&&page&&!view.hidden){
   watchRoom(stage,bar);
   const s=stage.getBoundingClientRect(),r=view.getBoundingClientRect(),tabs=r.top-view.parentElement.getBoundingClientRect().top;
   const floor=(bar&&getComputedStyle(bar).position==='fixed'?bar.getBoundingClientRect().top:innerHeight)-12;
   const top=r.top+scrollY,chrome=view.offsetHeight-scroll.offsetHeight,sticky=r.left<s.right-1&&getComputedStyle(stage).position==='sticky';
   let height=floor-top;
   // The one-row transport bar only shows on a page scrolled this way, so it keeps the layout it was folded in.
   if(sticky&&(height-chrome<MIN_GRAPHS||document.body.classList.contains('transport-mini')))height=floor-(parseFloat(getComputedStyle(stage).top)+stage.offsetHeight+tabs);
   height=Math.max(chrome+MIN_GRAPHS,Math.floor(height));
   if(view.style.height!==height+'px')view.style.height=height+'px';
   // What follows the view down to the end of the page, without the room this sets.
   const padding=parseFloat(getComputedStyle(page).paddingBottom)||0,after=page.getBoundingClientRect().bottom-padding-view.getBoundingClientRect().bottom;
   const room=Math.max(0,Math.round(innerHeight-floor-after))+'px';
   if(page.style.paddingBottom!==room)page.style.paddingBottom=room;
  }else if(page?.style.paddingBottom)page.style.paddingBottom='';
  const list=[...cards.values()];if(!list.length)return;
  const chrome=list.reduce((sum,card)=>sum+card.card.offsetHeight-card.plot.offsetHeight,0)+(footNote.parentElement===scroll?footNote.offsetHeight:0);
  const next=Math.max(110,Math.min(240,Math.floor((scroll.clientHeight-chrome)/list.length)));
  if(next!==plotHeight){plotHeight=next;scroll.style.setProperty('--plot-height',next+'px');for(const card of list)card.cache=''}
 }
 window.addEventListener('resize',()=>{measured=false;update()},{passive:true});
 // The transport bar folding into one row, the video's full size and the app bar folding away change the room.
 // Watched from the first fit: opened from the list, this script runs before the replay page is in the document.
 let watching=false;
 function watchRoom(stage,bar){
  if(watching)return;watching=true;
  const refit=()=>{if(!measured||tab!=='telemetry')return;measured=false;update()},watch=new ResizeObserver(refit);watch.observe(stage);if(bar)watch.observe(bar);
  new MutationObserver(refit).observe(document.body,{attributes:true,attributeFilter:['class']});
 }
 // A card that changes height (its legend wraps, a note appears) moves the ones below it: measured again next frame.
 const cardWatch=new ResizeObserver(()=>{measured=false;if(!remeasureFrame)remeasureFrame=requestAnimationFrame(()=>{remeasureFrame=0;update()})});
 function zoom(factor){
  if(!payload)return;
  const range=domain(),duration=data.duration,current=zoomMotion?(zoomMotion.target??duration):range[1]-range[0];
  const target=factor===null?null:Math.min(duration,Math.max(.5,current*factor));
  stopZoom();zoomMotion={from:range,target,began:performance.now()};update();
 }
 $('graphZoomIn').onclick=()=>zoom(.5);$('graphZoomOut').onclick=()=>zoom(2);$('graphReset').onclick=()=>zoom(null);
 retryLive.onclick=$('retryTelemetry').onclick=()=>{loadedKey=failedKey=null;void load()};
 window.addEventListener('rv:themechange',()=>{readChartInk();renderEvents();for(const card of cards.values())card.cache='';update()});
 {const remeasure=()=>{measured=false;update()};scroll.addEventListener('scroll',remeasure,{passive:true});new ResizeObserver(remeasure).observe(scroll)}
 const dialog=$('graphDialog'),opener=$('chooseGraphs');let oldOverflow='',dialogOpen=false;
 const options=$('graphOptions'),rows=new Map();let drag=null,dragFrame=0;
 function arrangeOptions(){
  for(const graph of graphs)options.append(rows.get(graph.id));
 }
 function moveGraph(id,to){
  const from=graphs.findIndex(g=>g.id===id);if(from===to||to<0||to>=graphs.length)return;
  graphs.splice(to,0,graphs.splice(from,1)[0]);
  try{localStorage.setItem(orderKey,JSON.stringify(graphs.map(g=>g.id)))}catch{}
  arrangeOptions();rebuild();$('graphOrderStatus').textContent=graphs[to].title+' · '+(to+1)+'번째로 이동했습니다.';
 }
 function dragTarget(){
  if(!drag)return;
  drag.row.style.transform=`translate3d(${drag.x-drag.grabX}px,${drag.y-drag.grabY}px,0)`;
  const others=[...options.querySelectorAll('.graph-option')].filter(row=>row!==drag.row);
  const index=others.findIndex(row=>{const r=row.getBoundingClientRect();return drag.y<r.top+r.height/2});
  const target=index<0?others.length:index;
  if(target!==drag.target){drag.target=target;options.insertBefore(drag.placeholder,others[target]||null)}
 }
 function dragScroll(){
  if(!drag)return;
  const r=dialog.getBoundingClientRect(),top=r.top+dialog.querySelector('.rv-choice-header').offsetHeight;
  if(drag.y<top+32)dialog.scrollTop-=8;else if(drag.y>r.bottom-32)dialog.scrollTop+=8;
  dragTarget();dragFrame=requestAnimationFrame(dragScroll);
 }
 function finishDrag(commit=false){
  if(!drag)return;const current=drag;drag=null;cancelAnimationFrame(dragFrame);
  if(current.handle.hasPointerCapture(current.pointer))current.handle.releasePointerCapture(current.pointer);
  current.row.classList.remove('graph-dragging');current.row.style.removeProperty('width');current.row.style.removeProperty('transform');current.placeholder.remove();dialog.classList.remove('graph-sorting');
  if(commit)moveGraph(current.id,current.target);
  current.handle.focus({preventScroll:true});
 }
 for(const graph of graphs){
  const row=document.createElement('div');row.className='graph-option';row.dataset.graph=graph.id;
  const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.value=graph.id;input.checked=selected.has(graph.id);
  input.onchange=()=>{input.checked?selected.add(graph.id):selected.delete(graph.id);try{localStorage.setItem(key,JSON.stringify([...selected]))}catch{}rebuild()};label.append(input,document.createTextNode(graph.title));
  const handle=document.createElement('button');handle.type='button';handle.className='graph-handle';handle.textContent='⠿';handle.setAttribute('aria-label',graph.title+' 드래그하여 순서 변경');
  handle.onpointerdown=e=>{
   if(e.button!==0||drag)return;e.preventDefault();
   const r=row.getBoundingClientRect(),placeholder=document.createElement('div');placeholder.className='graph-placeholder';placeholder.style.height=r.height+'px';placeholder.setAttribute('aria-hidden','true');
   row.before(placeholder);row.style.width=r.width+'px';row.classList.add('graph-dragging');dialog.classList.add('graph-sorting');
   drag={id:graph.id,target:graphs.findIndex(g=>g.id===graph.id),pointer:e.pointerId,handle,row,placeholder,grabX:e.clientX-r.left,grabY:e.clientY-r.top,x:e.clientX,y:e.clientY};
   handle.setPointerCapture(e.pointerId);dragTarget();dragFrame=requestAnimationFrame(dragScroll);
  };
  handle.onpointermove=e=>{if(drag?.pointer!==e.pointerId)return;drag.x=e.clientX;drag.y=e.clientY;dragTarget()};
  handle.onpointerup=e=>{if(drag?.pointer===e.pointerId){drag.x=e.clientX;drag.y=e.clientY;dragTarget();finishDrag(true)}};
  handle.onpointercancel=()=>finishDrag();handle.onlostpointercapture=()=>finishDrag();
  row.append(label,handle);
  rows.set(graph.id,row);
 }
 arrangeOptions();
 opener.onclick=()=>{if(dialog.open)return;oldOverflow=document.body.style.overflow;document.body.style.overflow='hidden';dialogOpen=true;dialog.showModal();$('graphDialogClose').focus({preventScroll:true})};
 function finishClose(){if(!dialogOpen)return;dialogOpen=false;document.body.style.overflow=oldOverflow;opener.focus({preventScroll:true})}
 function close(){finishDrag();dialog.close();finishClose()}
 $('graphOrderReset').onclick=()=>{finishDrag();graphs.splice(0,graphs.length,...defaultGraphs);try{localStorage.removeItem(orderKey)}catch{}arrangeOptions();rebuild();$('graphOrderStatus').textContent='기본 순서로 초기화했습니다. 선택한 그래프는 유지됩니다.'};
 $('graphDialogClose').onclick=close;dialog.addEventListener('cancel',e=>{e.preventDefault();close()});dialog.addEventListener('close',()=>{if(!dialog.open)finishClose()});
 dialog.onclick=e=>{if(e.target!==dialog)return;const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close()};
 window.renderTelemetry=update;rebuild();selectTab(tab,false);
 document.fonts.ready.then(()=>{for(const card of cards.values())card.cache=null;measured=false;if(scroll.isConnected)update()});
})();
