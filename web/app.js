'use strict';
const $=id=>document.getElementById(id),v=$('video'),canvas=$('road'),ctx=canvas.getContext('2d');
let data=null,t=0,idx=0,playing=false,last=0,loading=true,videoReadyPending=false;
const checked=id=>$(id).checked;
// The analysis panel's work (the 주행 상황 drawing and tables, the vehicle graphs) is skipped while the panel is off
// screen, and done again as soon as it comes back.
let analysisOnScreen=true;
new IntersectionObserver(entries=>{const on=entries.at(-1).isIntersecting;if(on===analysisOnScreen)return;analysisOnScreen=on;if(on&&typeof render==='function')render()}).observe(document.querySelector('.road-panel'));
const roadShown=()=>analysisOnScreen&&!$('roadView').hidden;
// Show the selected log name while replay data is loading.
try{
 const from=JSON.parse(sessionStorage.getItem('rv-route')||'null');sessionStorage.removeItem('rv-route');
 if(from?.id===location.pathname.split('/').filter(Boolean).at(-1))$('route').textContent=from.text;
}catch{}
function clock(n){n=Math.max(0,n);return `${Math.floor(n/60)}:${(n%60).toFixed(2).padStart(5,'0')}`}
function nearest(time){const f=data.frames;let a=0,b=f.length-1;while(a<b){const m=(a+b)>>1;if(f[m].t<time)a=m+1;else b=m}return a>0&&Math.abs(f[a-1].t-time)<Math.abs(f[a].t-time)?a-1:a}
// The play button is an icon; its hidden text stays the accessible name.
// The play triangle is two halves that pull apart into the pause bars (and close back into the triangle) over 240 ms
// on the standard curve. Each half is a quadrilateral with matching corners, so the shapes interpolate point by point.
const PLAY_ICON=[[7,4,13.5,8,13.5,16,7,20],[13.5,8,20,12,20,12,13.5,16]],PAUSE_ICON=[[6,4,10,4,10,20,6,20],[14,4,18,4,18,20,14,20]];
let playIconFrame=0,playIconShape=PLAY_ICON;
function drawPlayIcon(shape){playIconShape=shape;$('play').querySelectorAll('.icon-playpause path').forEach((path,i)=>{const p=shape[i].map(v=>+v.toFixed(2));path.setAttribute('d',`M${p[0]} ${p[1]}L${p[2]} ${p[3]}L${p[4]} ${p[5]}L${p[6]} ${p[7]}Z`)})}
function morphPlayIcon(on){
 cancelAnimationFrame(playIconFrame);const from=playIconShape,to=on?PAUSE_ICON:PLAY_ICON;
 if(matchMedia('(prefers-reduced-motion: reduce)').matches){drawPlayIcon(to);return}
 const start=performance.now(),ease=x=>{let lo=0,hi=1;for(let i=0;i<24;i++){const m=(lo+hi)/2,bx=3*.4*m*(1-m)**2+3*.2*m*m*(1-m)+m**3;if(bx<x)lo=m;else hi=m}const m=(lo+hi)/2;return 3*m*m*(1-m)+m**3};
 // The curve's bisection ends a hair short of 1, so the end is taken from the time: the loop stops after 240 ms.
 const step=now=>{const x=Math.min(1,(now-start)/240),k=x<1?ease(x):1;drawPlayIcon(from.map((half,i)=>half.map((v,j)=>v+(to[i][j]-v)*k)));if(k<1)playIconFrame=requestAnimationFrame(step)};
 playIconFrame=requestAnimationFrame(step);
}
function playLabel(on){const button=$('play'),was=button.dataset.playing==='true';button.querySelector('.play-label').textContent=on?'일시정지':'재생';button.dataset.playing=String(on);if(was!==on)morphPlayIcon(on)}
function pause(){resetWatch();playing=false;pauseVideo();playLabel(false);renderTime()}
let videoPlayPending=false,videoPauseRevision=0,videoSource=null,resumeAfterVideo=false;
const failedVideos=new Set();
let pendingVideoSeek=null,seekPointer=null,seekReleased=false;
// The video owns the clock while visible. Invalidate even callbacks already queued by the compositor.
let videoFrameRequest=null,videoFrameEpoch=0,picture=null,pictureTick=null;
function resetPicture(){
 videoFrameEpoch++;picture=null;pictureTick=null;
 if(videoFrameRequest!==null)v.cancelVideoFrameCallback?.(videoFrameRequest);
 videoFrameRequest=null;
}
function pauseVideo(){resetPicture();videoPauseRevision++;v.pause()}
function watchPicture(){
 if(!v.requestVideoFrameCallback||videoFrameRequest!==null||v.paused||v.seeking||v.ended||v.readyState<3)return;
 const epoch=videoFrameEpoch;
 videoFrameRequest=v.requestVideoFrameCallback((_,meta)=>{
  if(epoch!==videoFrameEpoch)return;
  videoFrameRequest=null;
  if(!playing||v.paused||v.seeking||v.readyState<3||pendingVideoSeek!==null)return;
  if(Number.isFinite(meta.mediaTime)){frameCount++;lastMedia=meta.mediaTime;picture={time:meta.mediaTime,media:v.currentTime}}
  watchPicture();
 });
}
function pictureTime(now){
 const {start,duration,frames}=data.video;
 const current=v.currentTime,media=start+current;
 if(!v.requestVideoFrameCallback)return media;
 const step=frames>0&&duration>0?duration/frames:.05;
 // A compositor timestamp can jump by two refresh periods even when these
 // callbacks actually ran only one period apart. Measure between ready ticks.
 const at=performance.now(),delta=pictureTick===null||!picture?now-last:at-pictureTick;
 pictureTick=at;
 const elapsed=Math.max(0,delta)*v.playbackRate/1000,next=t+elapsed;
 // Explicit seeks already set t and invalidate the picture. Re-lock immediately after
 // a genuine clock discontinuity, including a long suspension with no media progress.
 if(Math.abs(media-next)>Math.max(.12,2*step))return media<t&&t-media<=step?t:media;
 if(!picture&&Math.abs(media-t)<.0005)return Math.min(media+step,next);
 // A callback can land on either side of a paint. Carry its presentation offset
 // forward on the media clock, fading back to currentTime if callbacks dry up.
 let target=media;
 if(picture){
  const age=Math.max(0,current-picture.media);
  const weight=Math.max(0,1-age/(2*step));
  target+=weight*Math.max(-step,Math.min(step,picture.time-picture.media));
 }
 const error=target-next;
 // Slew by at most 10% of this tick, independent of display rate. Bound prediction
 // even if readyState hasn't yet caught up with a decoder stall.
 const correction=Math.sign(error)*Math.min(Math.abs(error)*Math.min(1,elapsed/.15),elapsed*.1);
 return Math.max(t,Math.min(media+step,next+correction));
}
for(const event of ['seeking','waiting','emptied','ratechange'])v.addEventListener(event,resetPicture);
const LOG_EDGE_TOLERANCE=.1;
const LEADING_FILL=.25;  // as the vehicle data panel previews a leading sample (telemetry.js current())
function recordingEndTolerance(cadence){
 return Math.min(.25,Math.max(LOG_EDGE_TOLERANCE,Number.isFinite(cadence)&&cadence>0?cadence*3:0));
}
function sampleEndTolerance(times){
 const recent=times.slice(-12),intervals=recent.slice(1).map((time,i)=>time-recent[i]).filter(dt=>dt>0);
 if(intervals.length<3)return LOG_EDGE_TOLERANCE;
 const cadence=[...intervals].sort((a,b)=>a-b)[Math.floor(intervals.length/2)];
 // Missing tail samples are not an end-time rounding error.
 if(intervals.slice(-3).some(dt=>dt>cadence*2+1e-6))return 0;
 return recordingEndTolerance(cadence);
}
function recordingEndAvailable(end,tolerance){
 const tail=data.duration-end;
 return Number.isFinite(end)&&t>=end-1e-6&&t<=data.duration+1e-6&&tail>=-1e-6&&tail<=tolerance+1e-6;
}
function finalVideoFrame(){
 if(!data?.video)return false;
 const video=data.video,cadence=video.frames>0?video.duration/video.frames:null;
 return recordingEndAvailable(video.start+video.duration,recordingEndTolerance(cadence));
}
function firstVideoFrame(){return !!data?.video&&data.video.start>0&&data.video.start<=LOG_EDGE_TOLERANCE+1e-6&&t>=0&&t<data.video.start}
function videoAvailable(){return !!data?.video&&(t>=data.video.start||firstVideoFrame())&&(t<data.video.start+data.video.duration||finalVideoFrame())}
function finalModelFrame(){
 const frames=data.frames,last=frames.at(-1);
 return t>=last.t&&recordingEndAvailable(last.t,sampleEndTolerance(frames.slice(-12).map(f=>f.t)));
}
function frameAvailable(f){
 const start=data.logStart??data.frames[0].t,end=data.frames.at(-1).t;
 if(t>end)return f===data.frames.at(-1)&&finalModelFrame();
 return t>=start-LOG_EDGE_TOLERANCE-1e-6&&Math.abs(f.t-t)<.16;
}
function missingModelMessage(){
 const start=data.logStart??data.frames[0].t,end=data.frames.at(-1).t;
 if(t<start-LOG_EDGE_TOLERANCE-1e-6)return '아직 로그 데이터가 시작되지 않은 구간입니다.';
 if(t>end&&!finalModelFrame())return '로그 데이터가 종료된 구간입니다.';
 return '이 시점의 유효한 모델 데이터 없음';
}
function syncVideo(seek=false){
 const visible=videoAvailable(),wasHidden=v.hidden,hold=finalVideoFrame();
 // Called every frame while playing: only changes are written.
 const note=$('noVideo'),text=!data?.video?'이 로그에 동기화 가능한 영상이 없습니다.':t<data.video.start?'아직 영상이 시작되지 않은 구간입니다.':playing?'영상이 종료되었습니다. 로그 재생을 계속합니다.':'영상이 종료된 구간입니다.';
 if(wasHidden===visible)v.hidden=!visible;if(note.hidden!==visible)note.hidden=visible;if(note.textContent!==text)note.textContent=text;
 if(!visible){pendingVideoSeek=null;pauseVideo();return}
 const duration=Number.isFinite(v.duration)?v.duration:data.video.duration;
 const target=Math.max(0,Math.min(hold?duration:t-data.video.start,duration-.001));
 // Keep only the latest requested position until the current asynchronous seek finishes.
 if(seek||wasHidden){resetPicture();pendingVideoSeek=target}
 // Releasing the seek bar goes straight to the final position, replacing a preview seek still in flight: with a
 // video read over the network (Google Drive) waiting for that one first would cost another round trip.
 const released=seekReleased;seekReleased=false;
 if(v.readyState>=1&&(!v.seeking||released)){
  const requested=pendingVideoSeek;pendingVideoSeek=null;
  // Ordinary playback follows the presented picture. Only explicit seeks and held edges move the decoder.
  const next=requested??target;
  if((requested!==null||hold)&&Math.abs(v.currentTime-next)>(hold ? .002 : .0005))v.currentTime=next;
 }
 // Hold boundary frames; play() on ended media would rewind it to frame zero.
 if(hold||firstVideoFrame()||t>=data.duration){pauseVideo();return}
 if(playing&&seekPointer===null&&v.paused&&!videoPlayPending&&!v.seeking&&pendingVideoSeek===null&&!v.ended&&v.readyState>=3){
  const request=videoPlayPending={revision:videoPauseRevision};
  v.play().catch(e=>{
   // A failed local copy has its own error handler that restores this camera's stream.
   if(v.error&&v.src===wholeVideo?.url)return;
   if(request.revision===videoPauseRevision&&playing&&videoAvailable()&&!finalVideoFrame())videoFailure('영상을 재생할 수 없습니다. '+e.message);
  }).finally(()=>{
   if(videoPlayPending!==request)return;
   videoPlayPending=false;
   if(!playing||seekPointer!==null||!videoAvailable()||firstVideoFrame()||finalVideoFrame())pauseVideo();
  });
 }
 if(playing&&seekPointer===null&&pendingVideoSeek===null)watchPicture();
}
function updateVideoBuffer(){
 const container=$('videoBuffered');container.replaceChildren();
 if(!data?.video||!(data.duration>0)||v.readyState===0)return;
 const ranges=v.buffered,offset=data.video.start;
 for(let i=0;i<ranges.length;i++){
  const start=Math.max(0,offset+ranges.start(i));
  const end=Math.min(data.duration,offset+data.video.duration,offset+ranges.end(i));
  if(end<=start)continue;
  const segment=document.createElement('span');
  segment.style.left=`${start/data.duration*100}%`;segment.style.width=`${(end-start)/data.duration*100}%`;
  container.append(segment);
 }
}
for(const event of ['progress','loadedmetadata','loadeddata','durationchange','emptied','seeked'])v.addEventListener(event,updateVideoBuffer);
// The video frame takes the picture's own aspect ratio (front cameras differ: 526:330, 16:9 …), so no black bars are
// added above and below a wider picture.
function videoAspect(){return Number(document.body.style.getPropertyValue('--video-ar'))||526/330}
// The last picture's ratio is remembered, so the next page opens at the size its video will take instead of jumping.
try{const ar=Number(localStorage.getItem('roadviewer-video-ar'));if(ar>.5&&ar<4)document.body.style.setProperty('--video-ar',String(ar))}catch{}
v.addEventListener('loadedmetadata',()=>{if(!v.videoWidth||!v.videoHeight)return;const ar=String(+(v.videoWidth/v.videoHeight).toFixed(4));document.body.style.setProperty('--video-ar',ar);try{localStorage.setItem('roadviewer-video-ar',ar)}catch{}});
// The time readout is a toggle that swaps current time (default) for the total length in the same reserved width; the label carries both.
let timeTotal=false;try{timeTotal=localStorage.getItem('roadviewer-time-total')==='1'}catch{}
// Playback calls it every frame: the texts are written when they change at the precision shown, the label (title,
// aria-label) at most once a second while playing (lazy) and right away otherwise.
let timeLabelAt=-Infinity;
function renderTime(lazy=false){
 const el=$('time'),now=clock(t),total=clock(data?.duration||0),pressed=String(timeTotal),at=performance.now();
 if(el.children[0].textContent!==now)el.children[0].textContent=now;if(el.children[1].textContent!==total)el.children[1].textContent=total;
 if(el.getAttribute('aria-pressed')!==pressed)el.setAttribute('aria-pressed',pressed);
 if(lazy&&at-timeLabelAt<1000)return;timeLabelAt=at;
 const label=`${now} / ${total} · 눌러서 전체 길이 표시/숨기기`;if(el.getAttribute('aria-label')!==label){el.title=label;el.setAttribute('aria-label',label)}
}
$('time').onclick=()=>{timeTotal=!timeTotal;try{timeTotal?localStorage.setItem('roadviewer-time-total','1'):localStorage.removeItem('roadviewer-time-total')}catch{}renderTime()};renderTime();
const recordedTime=$('recordedTime');
let segmentStartedAt=null,recordedSecond=null;
const validRecordedTime=seconds=>Number.isFinite(seconds)&&seconds>=1420070400&&seconds<253402300800;
function renderRecordedTime(){
 if(!data)return;
 const source=data.video,exact=validRecordedTime(data.timelineStartedAt);
 // While a seek is pending, show its target. Otherwise the media clock follows the picture.
 const mediaTime=source&&videoAvailable()?(v.readyState>=1&&!v.seeking&&pendingVideoSeek===null
  ?v.currentTime:Math.max(0,t-source.start)):null;
 const start=exact?data.timelineStartedAt:segmentStartedAt;
 const videoStart=source?.start??0;
 const elapsed=exact?(mediaTime===null?t:videoStart+mediaTime):mediaTime??Math.max(0,t-videoStart);
 const seconds=validRecordedTime(start)?start+elapsed:null;
 const second=validRecordedTime(seconds)?Math.floor(seconds):null;
 if(second===recordedSecond)return;
 recordedSecond=second;recordedTime.hidden=second===null;
 if(second===null){recordedTime.textContent='';recordedTime.removeAttribute('datetime');return}
 const date=new Date(second*1000),pad=n=>String(n).padStart(2,'0');
 recordedTime.dateTime=date.toISOString();
 recordedTime.textContent=`${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
v.addEventListener('timeupdate',renderRecordedTime);
let playedWidth='';
function setTime(time,seekVideo=true,lazy=false){
 if(!data)return;const previous=t;t=Math.max(0,Math.min(time,data.duration));idx=nearest(t);
 if(seekVideo&&!videoReadyPending)resetWatch();
 if(seekVideo&&t!==previous)window.dispatchEvent(new Event('rv:replayseek'));
 // Keep playback's layout reads ahead of the slider and time label writes.
 const advancing=lazy===true&&!seekVideo&&t<data.duration;
 if(!advancing)renderTransportTime(lazy);
 if(t>=data.duration&&seekPointer===null&&playing)pause();
 syncVideo(seekVideo);
 if(!advancing)renderRecordedTime();
 render(lazy);
 if(advancing){renderTransportTime(lazy);renderRecordedTime()}
 window.renderBookmarks?.();
 window.renderMiciFace?.();
}
function renderTransportTime(lazy){
 const seek=$('seek'),width=`${data.duration>0?(t/data.duration*100).toFixed(3):0}%`;
 if(Math.abs(seek.valueAsNumber-t)>=5e-4)seek.value=t;if(width!==playedWidth){playedWidth=width;$('seekPlayed').style.width=width}
 renderTime(lazy);
}
function step(n){if(loading)return;pause();if(data)setTime(data.frames[Math.max(0,Math.min(data.frames.length-1,idx+n))].t)}
let playbackLeaseAt=-Infinity,playbackLeaseSupported=false;
function refreshPlaybackLease(){
 if(!playbackLeaseSupported||!playing||!document.getElementById('play')||performance.now()-playbackLeaseAt<12000)return;
 playbackLeaseAt=performance.now();
 const id=location.pathname.split('/').filter(Boolean).at(-1);
 fetch('../../api/logs/'+encodeURIComponent(id)+'/playback',{method:'POST',headers:{'X-RoadViewer-Request':'1'}}).catch(()=>{});
}
function toggle(){if(!data||loading)return;if(playing){pause();return}if(t>=data.duration-.05)setTime(0);playing=true;refreshPlaybackLease();last=performance.now();playLabel(true);syncVideo(true)}
// Compare samples, never absolute frame totals. A visible scheduler gap is recorded but not charged.
function stepPlaybackWatch(state,s){
 const mode=!s.visible?'':s.preparing?'prepare':
  !s.playing||!s.following||s.seeking||!(s.rate>0)?'':s.paused||s.ready<3?'wait':'frames';
 const previous=state?.sample;
 const next={mode,sample:s,elapsed:0,gaps:0,maxGap:0,reason:''};
 if(!mode||state?.mode!==mode||s.now<previous.now)return next;
 const gap=s.gap??(s.now-previous.now>1000?s.now-previous.now:0);
 next.gaps=state.gaps+(s.gaps??Number(gap>0));next.maxGap=Math.max(state.maxGap,s.maxGap??gap);
 if(mode==='frames'){
  const valid=q=>Number.isInteger(q.total)&&Number.isInteger(q.dropped)&&q.total>=q.dropped&&q.dropped>=0;
  const total=s.total-previous.total,dropped=s.dropped-previous.dropped;
  const frames=valid(s)&&valid(previous)&&dropped>=0&&total>=dropped;
  const callbacks=s.callbacks!==null&&previous.callbacks!==null;
  if(frames&&total>dropped||callbacks&&s.callbacks>previous.callbacks&&Number.isFinite(previous.media)&&s.media>previous.media)return next;
  if(!callbacks&&!frames||valid(s)!==valid(previous)||valid(s)&&!frames||
     (s.callbacks===null)!==(previous.callbacks===null)||callbacks&&(s.callbacks<previous.callbacks||s.media<previous.media))return next;
 }
 next.elapsed=state.elapsed+Math.max(0,s.now-previous.now-gap);
 if(next.elapsed>=(mode==='frames'?12000:15000)){
  next.reason=state.reason||(mode==='prepare'?'영상 준비가 길어지고 있습니다':mode==='wait'?'영상 데이터를 기다리는 중입니다':
   s.time>previous.time?'영상 프레임 진행을 확인할 수 없습니다':'재생 시간이 멈춰 있습니다');
 }
 return next;
}
let watchState=null,recentNotice=null,frameCount=0,lastMedia=null,stageVisible=false;
let watchTick=null,skipped=0,gaps=0,maxGap=0;
const notice=$('videoNotice'),noticeStatus=$('videoNoticeStatus');
function resetWatch(){
 if(watchState?.reason){notice.hidden=true;noticeStatus.textContent=''}
 watchState=null;watchTick=null;skipped=gaps=maxGap=0;
}
function stageActive(){return stageVisible&&!document.hidden&&document.visibilityState==='visible'&&!document.body.hidden}
function playbackSample(now){
 let quality;
 try{quality=v.getVideoPlaybackQuality?.()}catch{}
 return {now,visible:stageActive(),playing,paused:v.paused,seeking:v.seeking||pendingVideoSeek!==null||seekPointer!==null,
  preparing:videoReadyPending,following:!v.hidden&&videoAvailable()&&!firstVideoFrame()&&!finalVideoFrame()&&!v.ended&&t<data.duration,
  rate:v.playbackRate,ready:v.readyState,width:v.videoWidth,time:v.currentTime,
  callbacks:v.requestVideoFrameCallback?frameCount:null,media:lastMedia,total:quality?.totalVideoFrames??null,dropped:quality?.droppedVideoFrames??null,
  gap:skipped,gaps,maxGap};
}
function observePlayback(){
 if(videoDisposed||!data?.video||!stageActive()||!v.src||v.error||storageRetryTimer!==null||seekPointer!==null||
    !videoReadyPending&&(!playing||v.hidden||v.ended||v.seeking||pendingVideoSeek!==null||t>=data.duration)){
  if(watchState)resetWatch();return;
 }
 const now=performance.now();
 if(watchTick!==null){
  const dt=now-watchTick;
  if(dt<0)resetWatch();
  if(dt>1000){skipped+=dt;gaps++;maxGap=Math.max(maxGap,dt)}
 }
 watchTick=now;
 if(watchState&&now-watchState.sample.now<500)return;
 const before=watchState,sample=playbackSample(now);
 watchState=stepPlaybackWatch(before,sample);skipped=gaps=maxGap=0;
 if(watchState.reason===before?.reason)return;
 notice.hidden=!watchState.reason||!$('error').hidden||!getComputedStyle(notice).getPropertyValue('--hud-h');
 noticeStatus.textContent=notice.hidden?'':watchState.reason;
 if(watchState.reason){
  notice.firstElementChild.textContent=watchState.mode==='frames'?'프레임 확인 필요 · ':'준비 지연 · ';
  recentNotice=diagnosisText(before.sample,sample,watchState);
 }
}
new IntersectionObserver(entries=>{stageVisible=entries.at(-1).isIntersecting;resetWatch()}).observe($('videoStage'));
document.addEventListener('visibilitychange',resetWatch);
window.addEventListener('pagehide',resetWatch);
// The initial pageshow can arrive several seconds into a stalled media load, while visible throughout.
window.addEventListener('pageshow',event=>{if(event.persisted)resetWatch()});
if(typeof onPageSuspend==='function')onPageSuspend(resetWatch);
if(typeof onPageResume==='function')onPageResume(resetWatch);
for(const event of ['seeking','seeked','waiting','playing','pause','ended','emptied','ratechange','error'])v.addEventListener(event,resetWatch);
function tick(now){
 observePlayback();
 now=Math.max(now,last);
 if(playing&&data){
  refreshPlaybackLease();
  const following=videoAvailable()&&!firstVideoFrame()&&!finalVideoFrame()&&!v.ended;
  const waiting=seekPointer!==null||following&&(v.paused||v.seeking||pendingVideoSeek!==null||v.readyState<3);
  if(waiting){if(pictureTick!==null||videoFrameRequest!==null)resetPicture();syncVideo()}
  else{
   const next=following?pictureTime(now):t+(now-last)/1000*Number($('speed').value);
   setTime(next>=data.duration-.001?data.duration:next,false,true);
   if(t>=data.duration){pause();playedToEnd()}
  }
 }else window.renderVideoOverlayMotion?.();
 last=now;requestAnimationFrame(tick);
}
let resumePlay=false;try{resumePlay=sessionStorage.getItem('rv-resume-play')===location.pathname.split('/').filter(Boolean).at(-1);sessionStorage.removeItem('rv-resume-play')}catch{}
function setPlaybackState(ready,message){
 // Arrived from a segment that was playing (goToLog): play on once, as soon as this one can.
 if(ready&&resumePlay){resumePlay=false;setTimeout(()=>{if(data&&!loading&&!playing)toggle()},0)}
 loading=!ready;$('play').disabled=!ready;
 $('playbackControls').hidden=!ready;$('playbackMessage').hidden=ready;if(ready)document.querySelector('.playback').style.minHeight='';
 $('playbackMessage').textContent=ready?'':message;$('status').textContent=message;$('status').dataset.state=ready?'ready':'busy';
}
function playbackError(message){pendingVideoSeek=null;seekPointer=null;videoReadyPending=false;pause();setPlaybackState(false,message);$('status').textContent='재생 불가';$('status').dataset.state='error';showError(message)}
function showError(message){if(message)resetWatch();$('errorText').textContent=message;$('error').hidden=!message;if(message)document.body.classList.remove('replay-loading')}
function reloadPage(){
 if(typeof globalThis.__rvReloadPage==='function'){globalThis.__rvReloadPage();return}
 try{if(window.top&&window.top!==window){window.top.location.reload();return}}catch{}
 window.location.reload();
}
$('errorRefresh').onclick=reloadPage;
// Replay files are stored as gzip. The browser inflates them itself, so no proxy needs to pass Content-Encoding.
const gzipReplay=typeof DecompressionStream==='function';
function replayUrl(url){return gzipReplay?url+(url.includes('?')?'&':'?')+'format=gzip':url}
async function readReplayJson(response){
 const bytes=new Uint8Array(await response.arrayBuffer());
 // Uncompressed answers (older conversions, or browsers without DecompressionStream) are plain JSON.
 if(bytes[0]!==0x1f||bytes[1]!==0x8b)return JSON.parse(new TextDecoder().decode(bytes));
 return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
}
// Undo compact.py: shared camera info, values derivable from others, and marker points.
// Derived geometry is bounded to recent frames (box fade needs short history).
const overlayGeometryCache=new Map(),wideBasisCache=new WeakMap();
// Radar and cluster distances (the lead, the target following distance) are measured from the front radar; the model's
// road coordinates from the camera, this far behind it (openpilot's RADAR_TO_CAMERA). Without it a near lead's mark sat
// well short of the car.
const RADAR_TO_CAMERA=1.52;
const CCNC_CAR_LENGTH=4.5,CCNC_CAR_WIDTH=1.8,CCNC_REFERENCE_HEIGHT=1.5;
function wideProjectionBasis(info){
 if(!info||!['calibrated','recalibrating'].includes(info.calibrationStatus)||![info.rpy,info.wideRpy].every(a=>Array.isArray(a)&&a.length===3&&a.every(Number.isFinite)))return null;
 if(wideBasisCache.has(info))return wideBasisCache.get(info);
 const sensor=info.wideSensor,device=info.device;
 const config=['ar0231','ox03c10'].includes(sensor)||(sensor==='unknown'&&['tici','pc'].includes(device))?[1928,1208,567]:sensor==='os04c10'&&['tici','tizi','mici'].includes(device)?[1344,760,425.25]:null;
 if(!config)return null;
 const rotation=([r,p,y])=>{const cr=Math.cos(r),sr=Math.sin(r),cp=Math.cos(p),sp=Math.sin(p),cy=Math.cos(y),sy=Math.sin(y);return [[cy*cp,cy*sp*sr-sy*cr,cy*sp*cr+sy*sr],[sy*cp,sy*sp*sr+cy*cr,sy*sp*cr-cy*sr],[-sp,cp*sr,cp*cr]]};
 // Same order as openpilot: view_from_device * wide_from_device * device_from_calib.
 const a=rotation(info.wideRpy),b=rotation(info.rpy),r=a.map(row=>[0,1,2].map(j=>row.reduce((sum,v,k)=>sum+v*b[k][j],0))),[w,h,f]=config;
 const basis=[0,1,2].map(i=>[.5*r[0][i]+f/w*r[1][i],.5*r[0][i]+f/h*r[2][i],r[0][i]]);
 wideBasisCache.set(info,basis);return basis;
}
function buildReplayOverlay(frame,g){
 const project=p=>p&&p.length===3&&p.every(Number.isFinite)?[0,1,2].map(k=>p.reduce((sum,v,i)=>sum+v*g.basis[i][k],0)):null;
 const screen=p=>{const q=project(p);if(!q||q[2]<=.1)return null;const uv=[q[0]/q[2],q[1]/q[2]];return uv.every(v=>Math.abs(v)<10)?uv:null};
 const sample=(points,x)=>{for(let i=1;i<points.length;i++){const a=points[i-1],b=points[i];if(a.length!==3||b.length!==3||![...a,...b].every(Number.isFinite))continue;if(a[0]<=x&&x<=b[0]&&b[0]>a[0]){const t=(x-a[0])/(b[0]-a[0]);return [x,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t]}}return null};
 const normal=(points,i)=>{const a=points[Math.max(0,i-1)],b=points[Math.min(points.length-1,i+1)],dx=b[0]-a[0],dy=b[1]-a[1],n=Math.hypot(dx,dy);return n?[-dy/n,dx/n,0]:[0,1,0]};
 const band=(points,confidence)=>{const width=.15*Math.max(0,Math.min(1,Number.isFinite(confidence)?confidence:0));return [-1,1].map(sign=>points.map((p,i)=>{const n=normal(points,i);return screen(p.map((v,k)=>v+n[k]*width*sign))}))};
 const inner=g.lanes.slice(1,3),path=g.position,height=g.height;
 const ground=x=>{if(!path.length)return height;const p=sample(path,x);return (p||path.reduce((a,b)=>Math.abs(a[0]-x)<=Math.abs(b[0]-x)?a:b))[2]+height};
 // The cluster TARGET's line and its 0.5 m sections towards the car, worked out once when first read (lazy below).
 const targets=()=>{
 let targetLine=[];const targetSections=[],road=frame.ccncRoad||{},distance=(road.distance||0)+RADAR_TO_CAMERA;
 if([1,3].includes(road.target)&&road.distance>0&&road.distance<204.6)targetLine=inner.map(points=>screen(sample(points,distance)));
 if(targetLine.length===2&&targetLine.every(Boolean))for(let i=0;i<17;i++){
  const a=sample(inner[0],distance-i*.5),b=sample(inner[1],distance-i*.5);if(!a||!b||a[0]<=0)break;
  const width=Math.hypot(...a.map((v,k)=>v-b[k]));if(width<.1)break;
  const center=a.map((v,k)=>(v+b[k])/2),side=a.map((v,k)=>(b[k]-v)/width);
  if(![-1,1].every(sign=>screen(center.map((v,k)=>v+sign*.9*side[k]))))break;
  targetSections.push([project(center),project(side)]);
 }
 if(targetSections.length){const [center,side]=targetSections[0];targetLine=[-1,1].map(sign=>{const p=center.map((v,k)=>v+sign*.9*side[k]);return [p[0]/p[2],p[1]/p[2]]})}
 return {targetLine,targetSections};
 };
 const markers=[];
 const tangent=(points,x,span=5)=>{
  if(!Array.isArray(points)||points.length<2||!Number.isFinite(x))return null;
  let minX=Infinity,maxX=-Infinity;
  for(let i=1;i<points.length;i++){
   const a=points[i-1],b=points[i];
   if(a?.length===3&&b?.length===3&&[...a,...b].every(Number.isFinite)&&b[0]>a[0]){
    if(a[0]<minX)minX=a[0];if(b[0]>maxX)maxX=b[0];
   }
  }
  // A short standstill path amplifies lateral noise into a false heading.
  if(!(maxX-minX>=span))return null;
  const x0=Math.max(minX,Math.min(x,maxX-span));
  const x1=Math.min(maxX,x0+span);
  const a=sample(points,x0),b=sample(points,x1);if(!a||!b)return null;
  const dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy);
  if(!(dx>0)||!Number.isFinite(length)||length<1e-6)return null;
  const fx=dx/length,fy=dy/length;
  return Number.isFinite(fx)&&Number.isFinite(fy)?[fx,fy]:null;
 };
 const laneTangent=(indices,x)=>{
  let sx=0,sy=0,weight=0;
  for(const i of indices){
   const p=frame.lp?.[i];
   if(!(Number.isFinite(p)&&p>=.5))continue;
   const t=tangent(g.lanes?.[i],x);if(!t)continue;
   sx+=t[0]*p;sy+=t[1]*p;weight+=p;
  }
  if(!(weight>0))return null;
  const length=Math.hypot(sx,sy);
  if(!Number.isFinite(length)||length<1e-6)return null;
  const fx=sx/length,fy=sy/length;
  return Number.isFinite(fx)&&Number.isFinite(fy)?[fx,fy]:null;
 };
 // FF follows modelV2.position first (lane tangent fallback); LF/RF prefer confident lane lines so an ego lane change does not twist side cars.
 const vehicleHeading=(slot,x)=>{
  if(slot==='LF')return laneTangent([0,1],x)||laneTangent([2],x)||tangent(path,x)||[1,0];
  if(slot==='RF')return laneTangent([2,3],x)||laneTangent([1],x)||tangent(path,x)||[1,0];
  return tangent(path,x)||laneTangent([1,2],x)||[1,0];
 };
 for(const [kind,targets] of [['model',frame.leads||[]],['selected',frame.selected?[frame.selected]:[]],['radar',frame.radarTargets||[]],['raw',frame.liveTracks||[]],['ccnc',frame.ccncTargets||[]]])targets.forEach((target,index)=>{
  // The model's leads are already in road coordinates; radar tracks, the radar lead and the CCNC cars are from the radar.
  const x=target.x+(kind==='model'?0:RADAR_TO_CAMERA),y=target.y??-target.yRel,p=[x,y,ground(x)],point=x>0?screen(p):null;if(!point)return;
  const marker={kind,index,point,projection:project(p)};
  if(kind==='ccnc'){
   const [fx,fy]=vehicleHeading(target.slot,x);
   marker.box=[];for(const up of [0,CCNC_REFERENCE_HEIGHT])for(const dx of [0,CCNC_CAR_LENGTH])for(const dy of [-CCNC_CAR_WIDTH/2,CCNC_CAR_WIDTH/2])marker.box.push(project([x+dx*fx-dy*fy,y+dx*fy+dy*fx,ground(x+dx*fx)-up]));
  }
  markers.push(marker);
 });
 // Own-lane lines marked dashed: one ribbon per dash, sampled every 0.5 m (same width rule as band()).
 const laneDashBands=()=>{const period=LANE_DASH+LANE_GAP,phase=laneDashPhase(frame);return g.lanes.map((points,i)=>{
  if(LANE_LINE_CODES[laneLineCode(frame,i)]?.type!=='dashed'||points.length<2||!points.every(p=>p.length===3&&p.every(Number.isFinite)))return null;
  const width=.15*Math.max(0,Math.min(1,Number.isFinite(frame.lp?.[i])?Math.min(.75,frame.lp[i]):0)),start=Math.max(0,points[0][0]),end=Math.min(120,points.at(-1)[0]),dashes=[];
  for(let from=Math.floor((start+phase)/period)*period-phase;from<end;from+=period){
   const a=Math.max(start,from),b=Math.min(end,from+LANE_DASH);if(b-a<.05)continue;
   const xs=[];for(let x=a;x<b;x+=.5)xs.push(x);xs.push(b);
   const ps=xs.map(x=>sample(points,x)).filter(Boolean);if(ps.length<2)continue;
   dashes.push([-1,1].map(sign=>ps.map((p,k)=>{const n=normal(ps,k);return screen(p.map((v,j)=>v+n[j]*width*sign))})));
  }
  return dashes;
 })};
 // Markers are built now; every other part when it is first read. The vehicle-box history (ccncBoxTransitions) reads
 // only the markers of up to a second of earlier frames: building their lanes, bands and dashes as well tripled the
 // cost of a frame after a seek (measured: 4.2 ms of a 5.3 ms first draw at desktop speed).
 const result={markers},lazy=(key,make)=>Object.defineProperty(result,key,{configurable:true,enumerable:true,get(){const value=make();Object.defineProperty(result,key,{value,writable:true,configurable:true,enumerable:true});return value}});
 let target=null;const targetPart=key=>()=>(target??=targets())[key];
 lazy('lanes',()=>g.lanes.map(line=>line.map(screen)));lazy('laneDashBands',laneDashBands);lazy('edges',()=>g.edges.map(line=>line.map(screen)));lazy('path',()=>path.map(([x,y,z])=>screen([x,y,z+height])));
 lazy('laneBands',()=>g.lanes.map((line,i)=>band(line,Math.min(.75,frame.lp?.[i]))));lazy('edgeBands',()=>g.edges.map((line,i)=>band(line,edgeConfidence(frame.es?.[i]))));
 lazy('blindspotX',()=>inner.map(points=>{if(points.length<2||!points.every(p=>Number.isFinite(p[0])))return [];const start=Math.max(0,points[0][0]),end=Math.min(40,points.at(-1)[0]);if(end<=start)return [];const xs=[start];for(let x=2;x<40;x+=2)if(start<x&&x<end)xs.push(x);xs.push(end);return xs}));
 lazy('blindspotPaths',()=>inner.map((points,i)=>result.blindspotX[i].map(x=>project(sample(points,x)))));
 lazy('pathX',()=>path.map(p=>p[0]));lazy('pathProjection',()=>path.map(([x,y,z])=>project([x,y,z+height])));lazy('pathSides',()=>path.map((p,i)=>project(normal(path,i))));
 lazy('targetLine',targetPart('targetLine'));lazy('targetSections',targetPart('targetSections'));lazy('heightDirection',()=>project([0,0,-1]));
 return result;
}
function frameOverlay(frame,source){
 if(!source?.geometry)return source;
 const wide=videoSource==='wide',cached=overlayGeometryCache.get(frame);
 if(cached&&cached.wide===wide)return cached.result;
 const basis=wide?wideProjectionBasis(frame.cameraInfo):source.geometry.basis;
 const result=basis?buildReplayOverlay(frame,{...source.geometry,basis}):null;
 if(result&&wide)result.wide=true;
 overlayGeometryCache.set(frame,{wide,result});
 if(overlayGeometryCache.size>32)overlayGeometryCache.delete(overlayGeometryCache.keys().next().value);
 return result;
}

// ADRV_0x161 LANELINE_LEFT/RIGHT (frame.ccncRoad.laneLeft/laneRight): the own-lane lines as sent to the cluster.
// Undocumented codes keep the default lane style. The dash pattern is a symbol (3 m line, 4 m gap) anchored to
// the distance travelled, so it flows past like paint.
const LANE_LINE_CODES={0:{color:'#8b97a6',type:'solid',label:'회색'},1:{color:'#8b97a6',type:'hidden',label:'숨김'},2:{color:'#eef3f8',type:'solid',label:'흰색 실선'},
 4:{color:'#ff9f43',type:'solid',label:'주황 실선'},6:{color:'#4cd964',type:'solid',label:'녹색 실선'},8:{color:'#eef3f8',type:'dashed',label:'흰색 점선'},10:{color:'#4cd964',type:'dashed',label:'녹색 점선'}};
const LANE_DASH=3,LANE_GAP=4;
function laneLineCode(frame,i){const road=frame?.ccncRoad;return i===1?road?.laneLeft:i===2?road?.laneRight:undefined}
function laneMarkingStyle(frame,i){return $('laneMarking')?.checked&&LANE_LINE_CODES[laneLineCode(frame,i)]||null}
function laneDashPhase(frame){const period=LANE_DASH+LANE_GAP;return (((frame?.odometer||0)%period)+period)%period}
// Replay format 2 (compact.py REPLAY_V): lane/edge points on the model's distance grid are stored as [y, z], and the
// top-down lanes/edges/position equal to the geometry's x/y are left out (null: the frame had none).
const flatLine=points=>points.filter(p=>Number.isFinite(p[0])&&Number.isFinite(p[1])).map(p=>[p[0],p[1]]);
function expandFlat(frame,g,grid){
 for(const key of ['lanes','edges'])if(Array.isArray(g[key]))g[key]=g[key].map(line=>line?.[0]?.length===2?line.map((p,i)=>[grid[i],p[0],p[1]]):line);
 for(const [key,lines] of [['lanes',true],['edges',true],['position',false]]){
  if(frame[key]===null)delete frame[key];
  else if(frame[key]===undefined&&g[key])frame[key]=lines?g[key].map(flatLine):flatLine(g[key]);
 }
}
const DRIVE_HUD_FIELDS=['drivingMode','gearShifter','gearStep','evModeActive','evModeValid'];
// Informational notices that never block playback on the player overlay:
// legacy skipped-event warnings, truncated last-segment trim notices, and log EOF recovery notices.
const HIDDEN_PLAYER_WARNINGS=[
 /^지원하지 않는 새 로그 이벤트/,
 /^\S+\s+영상 끝단 정리 적용: 영상 \d+프레임 \/ 로그 \d+프레임 중 \d+프레임만 유지 \(원본 파일 보존\)$/,
 /^로그 파일 끝이 압축 완료 전에 끊겨 완전한 메시지 \d+건까지만 복구했습니다\.$/,
 /^로그 파일 끝의 미완성 메시지를 제외하고 완전한 메시지 \d+건까지만 복구했습니다\.$/,
];
function filterPlayerWarnings(warnings){
 if(!Array.isArray(warnings))return [];
 return warnings.filter(w=>{const s=String(w??'').trim();return Boolean(s)&&!HIDDEN_PLAYER_WARNINGS.some(re=>re.test(s))});
}
function expandReplayData(replay){
 overlayGeometryCache.clear();
 if(Array.isArray(replay.warnings))replay.warnings=filterPlayerWarnings(replay.warnings);
 const infos=replay.cameraInfos,v2=replay.replayV===2,grid=replay.laneX||[],driveHud={};let odometer=0,previous=null;
 for(const frame of replay.frames){
  // The replay stores these values on change. Zero, 'unknown' and false clear a held value.
  for(const key of DRIVE_HUD_FIELDS){
   if(Object.hasOwn(frame,key))driveHud[key]=frame[key];
   else if(Object.hasOwn(driveHud,key))frame[key]=driveHud[key];
  }
  // Distance travelled, for lane dashes that move with the road.
  if(previous&&Number.isFinite(previous.egoSpeedKph)&&frame.t>previous.t&&frame.t-previous.t<1)odometer+=previous.egoSpeedKph/3.6*(frame.t-previous.t);
  frame.odometer=odometer;previous=frame;
  if(infos&&typeof frame.cameraInfo==='number')frame.cameraInfo=infos[frame.cameraInfo];
  frame.liveTracks?.forEach((target,i)=>{target.index??=i;target.y??=-target.yRel});
  frame.radarTargets?.forEach(target=>{target.y??=-target.yRel});
  if(frame.overlay?.geometry){if(v2)expandFlat(frame,frame.overlay.geometry,grid);let source=frame.overlay;Object.defineProperty(frame,'overlay',{configurable:true,enumerable:true,get:()=>frameOverlay(frame,source),set:value=>{source=value;overlayGeometryCache.delete(frame)}});continue}
  for(const marker of frame.overlay?.markers||[])if(!marker.point&&marker.projection){const [a,b,c]=marker.projection;marker.point=[a/c,b/c]}
 }
 // The first frame often comes before a message's first sample (CCNC lane codes and road signals arrive ~50 ms later):
 // the opening picture, shown paused before play, would otherwise differ from the one a moment into playback. Frames
 // in the first LEADING_FILL s take a value they lack from the first frame that has it within that window, never later.
 const start=replay.frames[0]?.t??0,leading=replay.frames.filter(frame=>frame.t-start<=LEADING_FILL);
 for(const frame of leading)for(const key of Object.keys(frame))if(frame[key]===null){const source=leading.find(f=>f.t>frame.t&&f[key]!=null);if(source)frame[key]=source[key]}
 if(!Array.isArray(replay.fcwEvents)){
  const derived=[];
  for(const frame of replay.frames){
   if(frame.fcw!==true||!Number.isFinite(frame.t))continue;
   const prev=derived.at(-1);
   if(prev&&frame.t-prev.end<=.25){prev.end=frame.t;prev.ticks++}
   else derived.push({start:frame.t,end:frame.t,ticks:1,alertText1:frame.fcwAlert?.text1,alertText2:frame.fcwAlert?.text2,alertType:frame.fcwAlert?.type,alertStatus:frame.fcwAlert?.status});
  }
  replay.fcwEvents=derived;
 }
 return replay;
}
const videoLabels={front:'고화질 전방',qcamera:'전방 · 저용량',wide:'와이드'};
// The camera a video opens on follows the per-browser choice for the connection in use (mobile data or Wi-Fi/wired).
// Only some browsers (Chromium on Android) report the connection type; elsewhere phones and tablets (touch, no hover)
// count as mobile data and other devices as Wi-Fi/wired.
const videoQuality={cellular:{key:'roadviewer-video-quality-cellular',default:'qcamera',label:'모바일 데이터'},wifi:{key:'roadviewer-video-quality-wifi',default:'front',label:'와이파이 · 유선'}};
function videoNetwork(){
 const type=navigator.connection?.type;
 if(type==='cellular')return {network:'cellular',known:true};
 if(['wifi','ethernet','wimax'].includes(type))return {network:'wifi',known:true};
 return {network:matchMedia('(hover:none),(pointer:coarse)').matches?'cellular':'wifi',known:false};
}
function preferredQuality(network){
 const choice=videoQuality[network];
 try{const saved=localStorage.getItem(choice.key);if(saved==='front'||saved==='qcamera')return saved}catch{}
 return choice.default;
}
// 마지막으로 고른 화질 유지 (off by default, kept in this browser): while on, the camera last picked from the camera list
// (wide too) opens first on every log, ahead of the connection's default quality; turning it on keeps the camera now shown.
// A camera the page fell back to after a failure is not a pick.
const KEEP_SOURCE_KEY='roadviewer-video-keep-last',LAST_SOURCE_KEY='roadviewer-video-last-source';
const keepingSource=()=>{try{return localStorage.getItem(KEEP_SOURCE_KEY)==='1'}catch{return false}};
function keptSource(){
 if(!keepingSource())return null;
 try{const saved=localStorage.getItem(LAST_SOURCE_KEY);return Object.hasOwn(videoLabels,saved)?saved:null}catch{return null}
}
function rememberSource(source){if(keepingSource()&&Object.hasOwn(videoLabels,source))try{localStorage.setItem(LAST_SOURCE_KEY,source)}catch{}}
const videoOrder=()=>{
 const order=preferredQuality(videoNetwork().network)==='qcamera'?['qcamera','front','wide']:['front','qcamera','wide'],kept=keptSource();
 return kept?[kept,...order.filter(key=>key!==kept)]:order;
};
function setupVideoSources(){
 failedVideos.clear();resumeAfterVideo=false;
 const choices=data.videos|| (data.video?{qcamera:data.video}:{}),select=$('videoSource');
 select.replaceChildren(...Object.keys(videoLabels).filter(key=>choices[key]).map(key=>new Option(videoLabels[key],key)));
 $('videoSourceControl').hidden=select.options.length<2;
 select.dispatchEvent(new Event('rv:sync'));
 return videoOrder().find(key=>choices[key])||null;
}
function selectVideo(source){
 if(videoDisposed)return;
 const info=(data.videos||{qcamera:data.video})[source];if(!info)return;
 if(source!==videoSource)recentNotice=null;
 pendingVideoSeek=null;seekPointer=null;
 resumeAfterVideo=playing||resumeAfterVideo;pause();videoPlayPending=false;videoSource=source;data.video=info;
 $('videoSource').value=source;$('videoSource').dispatchEvent(new Event('rv:sync'));
 $('cameraTitle').textContent=source==='wide'?'와이드 카메라':'전방 카메라';
 v.setAttribute('aria-label',videoLabels[source]);
 videoReadyPending=true;
 const id=location.pathname.split('/').filter(Boolean).at(-1);
 const url=new URL('../../api/logs/'+id+'/video',location.href);
 url.searchParams.set('v',data.key||Date.now());if(data.videos)url.searchParams.set('source',source);
 setPlaybackState(false,'영상을 불러오는 중입니다. 잠시 기다려 주세요.');
 dropWholeVideo(()=>loadVideoSource(url.href));updateVideoBuffer();setTime(t);
}
// The browser stops reading ahead while the video is paused, so a seek past what it has read waits for the network
// (and on long videos it keeps scattered pieces). Once the video can play, the whole file is read in the background
// (from the server's held copy for Drive/NAS videos), and the video switches to that copy while paused: from then on
// every seek within this video is immediate. Above WHOLE_VIDEO_MAX it stays streamed.
const WHOLE_VIDEO_MAX=256*2**20;
let wholeVideo=null,videoGeneration=0,videoDisposed=false;
function loadVideoSource(src){
 videoGeneration++;clearTimeout(storageRetryTimer);storageRetryTimer=null;
 pauseVideo();videoPlayPending=false;
 resetWatch();frameCount=0;lastMedia=null;
 if(src)v.src=src;else v.removeAttribute('src');
 v.load();
}
function dropWholeVideo(detach){
 const entry=wholeVideo;wholeVideo=null;entry?.controller.abort();
 detach();
 if(entry?.url&&v.src!==entry.url)URL.revokeObjectURL(entry.url);
}
function detachVideo(){dropWholeVideo(()=>loadVideoSource(null))}
if(typeof onPageDispose==='function')onPageDispose(()=>{
 videoDisposed=true;recentNotice=null;playing=false;videoReadyPending=false;
 clearTimeout(dataRetryTimer);detachVideo();
});
function readingCopy(entry){
 return !videoDisposed&&entry===wholeVideo&&!entry.controller.signal.aborted&&entry.src===v.src;
}
async function readWholeVideo(entry){
 const parts=[];let at=0,size=Infinity;
 while(at<size){
  if(!readingCopy(entry))return;
  const response=await fetch(entry.src,{signal:entry.controller.signal,headers:{Range:`bytes=${at}-`,'X-Roadviewer-Whole-Video':'1'}});
  if(!readingCopy(entry))return;
  if(response.status===200){size=Number(response.headers.get('Content-Length'))||0;if(size>WHOLE_VIDEO_MAX)throw Error('too big');parts.length=0;parts.push(await response.blob());break}
  if(response.status!==206)throw Error('status '+response.status);
  size=Number((response.headers.get('Content-Range')||'').split('/')[1]);if(!(size>0)||size>WHOLE_VIDEO_MAX)throw Error('size');
  const part=await response.blob();if(!readingCopy(entry))return;if(!part.size)throw Error('empty');parts.push(part);at+=part.size;
 }
 if(readingCopy(entry))return new Blob(parts,{type:'video/mp4'});
}
function startWholeVideo(){
 if(videoDisposed||!v.src||v.src.startsWith('blob:')||wholeVideo?.src===v.src)return;
 if(wholeVideo)dropWholeVideo(()=>{});
 const entry=wholeVideo={src:v.src,controller:new AbortController(),url:null};
 readWholeVideo(entry).then(blob=>{
  if(!blob||!readingCopy(entry))return;
  entry.url=URL.createObjectURL(blob);useWholeVideo();
 }).catch(()=>{if(wholeVideo===entry&&!entry.url)wholeVideo=null});
}
// Switched only while paused and settled, so a playing video does not stall; a later pause switches it.
function useWholeVideo(){
 const entry=wholeVideo;
 if(videoDisposed||!entry?.url||v.src!==entry.src||playing||!v.paused||v.seeking||videoReadyPending||seekPointer!==null||pendingVideoSeek!==null)return;
 loadVideoSource(entry.url);
}
for(const event of ['pause','seeked'])v.addEventListener(event,()=>{
 const generation=videoGeneration;
 if(!videoDisposed)setTimeout(()=>{if(generation===videoGeneration)useWholeVideo()});
});
function videoFailure(message,keepLog=false){
 if(!data?.video)return;
 failedVideos.add(videoSource);
 const source=videoOrder().find(key=>data.videos?.[key]&&!failedVideos.has(key));
 if(source){selectVideo(source);showError('선택한 영상을 읽지 못해 '+videoLabels[source]+' 영상으로 전환했습니다.');return}
 resumeAfterVideo=false;
 if(!keepLog){playbackError(message);return}
 // The video store is unreachable: the log replays without video; choosing a camera again retries.
 data.video=null;videoReadyPending=false;detachVideo();setPlaybackState(true,'재생 준비 완료');showError(message);setTime(t);
}
const STORAGE_FAILURE='영상 저장소에 연결할 수 없습니다. 저장소 연결을 확인하세요.',STORAGE_RETRIES=3;
let storageRetries=0,storageRetryTimer=null;
async function videoError(){
 // The <video> element hides the HTTP status; only after an error, one byte is requested to read it.
 if(videoDisposed||!data?.video||!v.src)return;
 const src=v.src,generation=videoGeneration;
 if(v.error&&src===wholeVideo?.url){
  // Invalidate any pending play() before load() rejects it. Keep this entry to avoid another copy.
  const entry=wholeVideo;entry.url=null;
  loadVideoSource(entry.src);URL.revokeObjectURL(src);return;
 }
 let status=0,body=null,after=5;
 try{
  const res=await fetch(src,{headers:{Range:'bytes=0-0'},cache:'no-store'});status=res.status;
  if(status===503){after=Number(res.headers.get('Retry-After'))||after;body=await res.json().catch(()=>null)}else res.body?.cancel();
 }catch{}
 if(videoDisposed||generation!==videoGeneration||v.src!==src||!data?.video)return;
 // The store was still being checked (first visit after a while): load the same video again shortly.
 if(status===503&&body?.error==='storage_checking'&&storageRetries<STORAGE_RETRIES){
  storageRetries++;setPlaybackState(false,'영상 저장소 연결을 확인하는 중입니다. 잠시 기다려 주세요.');
  clearTimeout(storageRetryTimer);storageRetryTimer=setTimeout(()=>{storageRetryTimer=null;if(!videoDisposed&&generation===videoGeneration&&v.src===src&&data?.video)selectVideo(videoSource)},Math.min(after,10)*1000);return;
 }
 // The server names the store that failed (Google Drive or the NAS).
 if(status===401)videoFailure('Home Assistant 세션이 만료되었습니다. 페이지를 새로고침해 주세요.');
 else if(status===503)videoFailure(typeof body?.message==='string'&&body.message?body.message:STORAGE_FAILURE,true);
 else videoFailure('브라우저가 영상을 읽지 못했습니다. Home Assistant 연결을 확인하고 새로고침해 주세요.');
}
$('videoSource').onchange=()=>{failedVideos.clear();rememberSource($('videoSource').value);selectVideo($('videoSource').value)};
let dataRetryTimer=null,recordingNameFiles={};
async function loadData(){const id=location.pathname.split('/').filter(Boolean).at(-1);clearTimeout(dataRetryTimer);const res=await fetch(replayUrl('../../api/logs/'+id+'/data'),{cache:'no-cache'});
 if(res.status===409){
  const state=await res.json();
  if(['queued','processing'].includes(state.status)){
   setPlaybackState(false,'로그 준비 중 · 완료되면 자동으로 불러옵니다');
   dataRetryTimer=setTimeout(()=>loadData().catch(e=>playbackError(e.message)),2000);return;
  }
  throw Error(state.error||'로그 변환에 실패했습니다. 목록을 확인하세요.');
 }
 if(!res.ok){
  if(res.status===401)throw Error('Home Assistant 세션이 만료되었습니다. 페이지를 새로고침해 주세요.');
  const issue=res.status===503?await res.json().catch(()=>null):null;
  throw Error(issue?.message||'로그를 불러오지 못했습니다. 목록을 확인하세요.');
 }
 playbackLeaseSupported=res.headers.get('X-RoadViewer-Playback')==='1';
 data=expandReplayData(await readReplayJson(res));showError('');document.body.classList.remove('replay-loading');renderRecordingName($('routeName'),data.route,recordingNameFiles).id='route';placeholderTitle();$('details').textContent=`${data.frames.length.toLocaleString()} 모델 프레임 · ${data.video?'영상 있음':'영상 없음'}`;$('seek').max=data.duration;$('end').textContent=clock(data.duration);const visibleWarnings=filterPlayerWarnings(data.warnings);$('warnings').textContent=visibleWarnings.join('\n');$('warnings').hidden=!visibleWarnings.length;$('noVideo').hidden=!!data.video;v.hidden=!data.video;renderFcwTimeline();t=0;const source=setupVideoSources();if(source){selectVideo(source)}else{videoSource=null;setPlaybackState(true,'재생 준비 완료')}updateVideoBuffer();setTime(0)}
// Transport presses glow and fade instead of rippling ([data-glow], ripple.js); the keys light their buttons too.
const flash=button=>window.rvGlow?.(button);
$('play').onclick=toggle;$('prev').onclick=()=>step(-1);$('next').onclick=()=>step(1);$('seek').oninput=()=>{setTime(Number($('seek').value));last=performance.now()};$('speed').onchange=()=>{resetWatch();resetPicture();v.playbackRate=Number($('speed').value)};
// Mouse and pen drag the native slider. Touch is driven from touch events on the whole seek bar: the browser's default
// (page scroll, the native slider, and the pointercancel an Android WebView sends when it claims the gesture) is
// prevented, and the time follows the finger's x wherever it moves until the finger lifts.
$('seek').addEventListener('pointerdown',e=>{if(loading||e.button!==0||e.pointerType==='touch')return;seekPointer=e.pointerId;pauseVideo()});
// While full screen is turned a quarter turn (see the full screen button), the page's x axis runs down the screen.
// This page's own stage (the root class can be a previous page's, until its full screen ends).
const stageTurned=()=>!!document.querySelector('.camera-panel')?.classList.contains('is-turned');
function seekFromX(point){
 const input=$('seek'),r=input.getBoundingClientRect(),thumb=16,min=Number(input.min),max=Number(input.max),turned=stageTurned();
 const start=turned?r.top:r.left,length=turned?r.height:r.width,at=turned?point.clientY:point.clientX;
 if(!(length>thumb)||!(max>min))return;
 const fraction=Math.max(0,Math.min(1,(at-start-thumb/2)/(length-thumb)));
 input.value=String(min+fraction*(max-min));input.dispatchEvent(new Event('input',{bubbles:true}));
}
{
 const bar=document.querySelector('.seekbar');let touchId=null;
 const own=e=>[...e.changedTouches].find(t=>t.identifier===touchId);
 bar.addEventListener('touchstart',e=>{
  if(loading||touchId!==null||e.target.closest('.bookmark-marker,.fcw-marker'))return;
  const t=e.changedTouches[0];touchId=t.identifier;e.preventDefault();
  seekPointer='touch';pauseVideo();seekFromX(t);
 },{passive:false});
 bar.addEventListener('touchmove',e=>{const t=own(e);if(!t)return;e.preventDefault();seekFromX(t)},{passive:false});
 const end=e=>{const t=own(e);if(!t)return;touchId=null;if(seekPointer==='touch')finishSeekDrag()};
 bar.addEventListener('touchend',end);bar.addEventListener('touchcancel',end);
}
function finishSeekDrag(){if(seekPointer===null)return;seekPointer=null;seekReleased=true;setTime(Number($('seek').value));seekReleased=false;last=performance.now()}
for(const event of ['pointerup','pointercancel'])window.addEventListener(event,e=>{if(e.pointerType!=='touch'&&e.pointerId===seekPointer)finishSeekDrag()});
window.addEventListener('blur',finishSeekDrag);
v.addEventListener('seeked',()=>{if(videoDisposed||!v.src)return;last=performance.now();if(data)syncVideo()});
v.addEventListener('canplay',()=>{
 if(videoDisposed||!v.src)return;
 last=performance.now();
 // A quick pause/resume waits for the pending play to settle. Once the decoder is ready
 // again after a seek or buffering, an interrupted request must not block the new one.
 if(videoPlayPending&&videoPlayPending.revision!==videoPauseRevision)videoPlayPending=false;
 if(playing&&data)syncVideo();
});
v.onloadedmetadata=()=>{if(videoDisposed||!v.src||!data||v.error)return;v.playbackRate=Number($('speed').value);setTime(t)};v.oncanplay=()=>{if(videoDisposed||!v.src)return;if(data?.video&&!v.error)startWholeVideo();if(data?.video&&!v.error&&videoReadyPending){videoReadyPending=false;storageRetries=0;setPlaybackState(true,'재생 준비 완료');if(resumeAfterVideo){resumeAfterVideo=false;playing=true;last=performance.now();playLabel(true);syncVideo(true)}}};v.onended=()=>{if(playing&&data?.video&&seekPointer===null&&pendingVideoSeek===null&&!v.seeking){setTime(Math.max(t,data.video.start+data.video.duration),false);last=performance.now();if(t>=data.duration){pause();playedToEnd()}}};v.onerror=videoError;  // the video can end a moment before the log's clock (after a pause, say): that is playing to the end too
for(const id of ['range','rearView','lanes','edges','leads','radarCenter','radarLeft','radarRight','liveTracks','ccncTargets','ccncMotion','vehicleBoxes','ccncRoad','laneMarking','gapLevel','gapTarget','boxLabels','boxLabelsBelow','pointLabels','bsdLabels','targetLabels','bsdWalls','hideScc','trackLabels','yRelLabels','distanceLabels','liveTrackLabels','speedLabels','relativeSpeedLabels','hideLabels'])$(id).onchange=render;
// Shortcuts: Space play/pause, ←/→ one frame, F full screen, PageUp/PageDown the previous/next playable segment.
// Speed shortcuts use the typed digit (including the number pad) and leave all inputs alone.
// Other shortcuts win wherever focus is (a clicked button, tab, chart, the seek bar, the title the shell focuses after a page
// change) and step aside only for text fields and an open dialog or replay menu. Keys are matched by code, so the
// Korean layout works too. On the window, in its capture phase: in the app shell a page's document is a proxy whose
// listeners land on the page root, which never hears keys while focus is on the body; a page script's bare
// addEventListener is the window's and is removed with the page.
const SPEED_KEYS=new Map([['1','1'],['2','2'],['3','4'],['4','0.5'],['5','0.25']]);
const SHORTCUT_KEYS=new Set(['Space','ArrowLeft','ArrowRight','KeyF','PageUp','PageDown']);
const TEXT_INPUT=/^(text|search|email|url|tel|password|number|date|time|datetime-local|month|week)$/;
const takesKeys=element=>element.isContentEditable||element.matches('textarea,select')||(element.matches('input')&&TEXT_INPUT.test(element.type))||!!element.closest('dialog[open],.replay-menu[open]');
function goToAdjacentSegment(direction){
 const blocks=[...$('segmentStrip').querySelectorAll('.segment-block')],here=blocks.findIndex(b=>b.hasAttribute('aria-current'));
 if(here<0)return;
 for(let i=here+direction;i>=0&&i<blocks.length;i+=direction)if(!blocks[i].disabled&&blocks[i].onclick){blocks[i].onclick();return}
}
addEventListener('keydown',e=>{
 if(e.defaultPrevented||e.ctrlKey||e.altKey||e.metaKey||e.isComposing)return;
 const rate=SPEED_KEYS.get(e.key);
 if(!rate&&!SHORTCUT_KEYS.has(e.code))return;
 const target=e.target instanceof Element?e.target:document.body;
 if(document.querySelector('dialog[open]')||takesKeys(target)||target.matches('.video-map.is-large .maplibregl-canvas'))return;
 if(rate&&target.matches('input'))return;
 e.preventDefault();e.stopPropagation();
 if(rate){
  const speed=$('speed');
  speed.value=rate;
  speed.dispatchEvent(new Event('input',{bubbles:true}));
  speed.dispatchEvent(new Event('change',{bubbles:true}));
 }else if(e.code==='Space'){flash($('play'));toggle()}
 else if(e.code==='ArrowLeft'){flash($('prev'));step(-1)}
 else if(e.code==='ArrowRight'){flash($('next'));step(1)}
 else if(e.code==='KeyF'){const button=$('fullscreenButton');if(!button.hidden)button.onclick()}
 else goToAdjacentSegment(e.code==='PageUp'?-1:1);
},true);
// The road map is not on the video, so its colours follow the screen mode. Dark values equal the original palette;
// literal colours shared with the video overlay are translated here only.
const MAP_TONES={'#57d9b0':'lane','#ff5c5c':'edge','#c4a5ff':'path','#81b5ff':'lead','#c5daff':'lead-text','#eee7bc':'selected','#78e9fa':'raw','#4aaaff':'ccnc','#8deeff':'ccnc-ff','#d09aff':'center','#ffda76':'left','#ff91b5':'right','#eef3f8':'white','#8b97a6':'gray','#ff9f43':'orange','#4cd964':'green','#62ed9e':'band','#edf7ff':'band-white','#55b9ff':'blue','#ffa65a':'band-orange','#ff6175':'red','#7be5ff':'target'};
let mapPalette={};
function readMapPalette(){const style=getComputedStyle(canvas);mapPalette={};for(const name of new Set([...Object.values(MAP_TONES),'grid','text','rear','axis','guide','ego','warn','lane-fill','asphalt','label']))mapPalette[name]=style.getPropertyValue('--map-'+name).trim()}
const mapInk=name=>mapPalette[name],tone=color=>mapPalette[MAP_TONES[color]]||color;
readMapPalette();
window.addEventListener('rv:themechange',()=>{readMapPalette();renderedFrame='';render()});
const targetStyle={center:{label:'중앙',color:'#d09aff',toggle:'radarCenter'},left:{label:'왼쪽',color:'#ffda76',toggle:'radarLeft'},right:{label:'오른쪽',color:'#ff91b5',toggle:'radarRight'}};
function setAttrIfChanged(el,name,value){if(el.getAttribute(name)!==value)el.setAttribute(name,value)}
function setTextIfChanged(el,value){if(el.textContent!==value)el.textContent=value}
function setHiddenIfChanged(el,value){if(el.hidden!==value)el.hidden=value}
const wheelTextures=['','_critical'].map(suffix=>new URL(`../../assets/carrot_wheel${suffix}.png`,location.href).href);
function renderSteering(f){
 const s=frameAvailable(f)?f.steering:null,labels={driver:'운전자 조향 개입',active:'조향 제어 중',inactive:'조향 제어 꺼짐',unknown:'상태 확인 불가'};
 const label=labels[s?.state]||labels.unknown;
 const detail=label+(s?.angle!=null?` · ${s.angle.toFixed(1)}°`:'')+(s?.torque==null?' · 토크 정보 없음':'')+(s?.critical?' · 핸들 조작 요청':'');
 setAttrIfChanged($('steeringStatus'),'title',detail);
 setHiddenIfChanged($('steeringBadge'),!(s?.state==='driver'&&s.active!==false));
 setAttrIfChanged($('steeringIcon'),'aria-label',detail);
 const [r,g,b]=(s?.color||[148,165,184]).map(v=>v/255);
 setAttrIfChanged($('wheelColor'),'values',`${r} 0 0 0 0 0 ${g} 0 0 0 0 0 ${b} 0 0 0 0 0 ${['driver','active'].includes(s?.state)?1:242/255} 0`);
 // A CSS transform (not the SVG attribute) so motion.css can glide between 20 Hz samples.
 const wheel=$('wheelRotate'),transform=`rotate(${-(s?.angle||0)}deg) scale(${s?.scale||1})`;
 if(wheel.style.transform!==transform)wheel.style.transform=transform;
 setAttrIfChanged($('wheelTexture'),'href',wheelTextures[s?.critical?1:0]);
 setAttrIfChanged($('wheelLane'),'visibility',s?.lane&&!s?.critical?'visible':'hidden');
 setAttrIfChanged($('wheelCritical'),'visibility',s?.critical?'visible':'hidden');
}
function laneAppearance(value,isLane=true){const p=Number.isFinite(value)?Math.max(0,Math.min(1,value)):0;return {width:15*(isLane?Math.min(.75,p):p),alpha:isLane&&p>.75?.075+(p-.75)*.5:.1*p,edge:p}}
function ribbonEdges(points,width){
 const left=[],right=[];
 points.forEach((p,i)=>{
  if(!p){left.push(null);right.push(null);return}
  const a=points[i-1]||p,b=points[i+1]||p,dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy)||1;
  const nx=-dy/length*width/2,ny=dx/length*width/2;
  left.push([p[0]+nx,p[1]+ny]);right.push([p[0]-nx,p[1]-ny]);
 });return [left,right];
}
function paintBand(ctx,left,right,color,alpha,edge=0,glow=false){
 ctx.save();ctx.fillStyle=color;ctx.strokeStyle=color;ctx.lineWidth=1;ctx.setLineDash([]);
 let a=[],b=[];
 function flush(){
  if(a.length>1){
   ctx.beginPath();[...a,...b.slice().reverse()].forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();ctx.globalAlpha=alpha;ctx.fill();
   if(edge>0){ctx.shadowColor=color;ctx.shadowBlur=glow?3:0;ctx.globalAlpha=edge;for(const line of [a,b]){ctx.beginPath();line.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.stroke()}ctx.shadowBlur=0}
  }a=[];b=[];
 }
 for(let i=0;i<Math.min(left.length,right.length);i++){if(left[i]&&right[i]){a.push(left[i]);b.push(right[i])}else flush()}flush();ctx.restore();
}
function edgeConfidence(std){return Number.isFinite(std)?1/(1+Math.max(0,std)):0}
function paintLane(ctx,points,probability,color='#57d9b0'){const s=laneAppearance(probability);if(s.width>0)paintBand(ctx,...ribbonEdges(points,s.width),color,s.alpha,s.edge)}
function limitRoadPoints(points,limit=40){const result=(points||[]).filter(p=>p&&p.every(Number.isFinite)&&p[0]>=0&&p[0]<limit);const end=targetAt(points,limit);if(end)result.push(end);return result}
const highlightColors=[null,'#62ed9e','#edf7ff','#55b9ff','#ffa65a','#ff6175'];
function highlightBands(road){return [road?.left===1?'#62ed9e':null,highlightColors[road?.highlight]||null,road?.right===1?'#62ed9e':null]}
function targetAt(points,x){for(let i=1;i<(points?.length||0);i++){const a=points[i-1],b=points[i];if(a[0]<=x&&x<=b[0]&&b[0]>a[0])return [x,a[1]+(b[1]-a[1])*(x-a[0])/(b[0]-a[0])]}return null}
// Blinker arrows (>>> / <<<): three per side, each a 6-point outline (back top, top front, tip, bottom front, back bottom,
// notch). The path chevrons on the video morph into these same outlines (video-overlay.js).
const BLINKER_SHAPE=[[0,-1],[.65,-1],[1.5,0],[.65,1],[0,1],[.85,0]];
function blinkerArrows(side,left,right,centerY,anchors=null,scale=1){
 const size=Math.max(10,Math.min(24,(right-left)/18))*scale,direction=side?1:-1,anchor=anchors?.[side];
 const origin=anchor?anchor[0]-direction*size*1.85:side?right-size*3.8:left+size*3.8,y=anchor?anchor[1]:centerY;
 return [0,1,2].map(i=>{const x=origin+direction*i*size*1.1;return BLINKER_SHAPE.map(([px,py])=>[x+direction*px*size,y+py*size])});
}
// The light running along the three arrows: arrow i is brightest at its moment of a 1.2 s cycle.
function blinkerPulse(time,i){if(!motionAllowed())return 1;const phase=((time%1.2)+1.2)%1.2;return .25+.75*Math.max(0,1-Math.abs(phase-(.2+i*.25))/.35)}
function drawBlinkers(ctx,road,time,left,right,centerY,anchors=null,glow=false,scale=1){
 if(!road)return;
 ctx.save();ctx.lineWidth=1.5;ctx.lineJoin='round';ctx.strokeStyle='#a0ffe1';ctx.fillStyle='#62edb9';
 for(const [side,active] of [[0,road.blinkerLeft],[1,road.blinkerRight]]){
  if(!active)continue;
  blinkerArrows(side,left,right,centerY,anchors,scale).forEach((points,i)=>{
   const pulse=blinkerPulse(time,i);
   ctx.beginPath();points.forEach((p,j)=>j?ctx.lineTo(...p):ctx.moveTo(...p));ctx.closePath();
   ctx.shadowBlur=0;ctx.globalAlpha=.24*pulse;ctx.fill();ctx.shadowColor='#a0ffe1';ctx.shadowBlur=glow?4:0;ctx.globalAlpha=pulse;ctx.stroke();
  });
 }ctx.restore();
}
// Progress (0..1, from log time so pause, seeks and replays agree) of one side's path chevrons turning into its blinker
// arrows: it rises at 1/`duration` per second while the blinker is on and falls at 1/`settle` while it is off (longer: the
// arrows travel back to chevron places that are themselves moving towards the car). It is summed along the log, so a
// blinker switched back mid-way turns the arrows round where they are. Samples off for under BLINKER_HOLD s still count
// as on. Without motion: 0 or 1 at once. The drawing eases it per arrow.
const BLINKER_MORPH=.9,BLINKER_SETTLE=1.2,BLINKER_HOLD=.25,BLINKER_WINDOW=12;
// The same with the movement it belongs to: settling (it began from the formed arrows: the blinker went off) or forming,
// and when it began (log time; the arrows' chevrons are picked then). A movement turned round mid-way keeps both, so the
// arrows go back the way they came; a new one begins only from rest (all chevrons, or all arrows).
function blinkerMorphState(frames,index,time,key,duration=BLINKER_MORPH,settle=BLINKER_SETTLE){
 const current=frames[index];if(!current)return {progress:0,settling:false,start:null};
 const lit=f=>!!(f?.roadSignals??f?.ccncRoad)?.[key];
 if(!motionAllowed())return {progress:lit(current)?1:0,settling:false,start:current.t};
 let i=index;while(i>0&&time-frames[i-1].t<=BLINKER_WINDOW)i--;
 // Before the window: at rest as the signal was then (at the log's start: nothing formed yet).
 let progress=i>0&&lit(frames[i])?1:0,settling=false,start=null,last=-Infinity,at=frames[i].t;
 // One stretch of log time at a time, at a fixed rate: on or off by the sample at its start (a sample holds until the
 // next), the hold counted from the last lit sample. So a sample arriving never changes the stretch before it.
 const run=(to,on)=>{
  const dt=to-at;if(!(dt>0))return;
  const before=progress;progress=Math.max(0,Math.min(1,progress+(on?dt/duration:-dt/settle)));
  if(progress!==before&&(before===0||before===1)){settling=before===1;start=at}  // a movement begins from rest
  at=to;
 };
 const advance=(f,to)=>{if(lit(f))last=f.t;const until=lit(f)?to:Math.min(to,Math.max(at,last+BLINKER_HOLD));run(until,true);run(to,false)};
 for(let j=i+1;j<=index;j++)advance(frames[j-1],frames[j].t);
 advance(current,time);
 return {progress,settling:progress>0&&progress<1?settling:false,start:progress>0?start:null};
}
function blinkerMorph(frames,index,time,key,duration=BLINKER_MORPH,settle=BLINKER_SETTLE){return blinkerMorphState(frames,index,time,key,duration,settle).progress}
// Derive easing from log time, so pause, reverse seeks and repeated playback are deterministic.
// The model path past the lead (video-overlay.js): ground dashes [from, to, alpha] from 1 m behind the lead's distance to
// the path's end, 3 m drawn every 6 m (fixed on the road, so they stay put as the lead moves), fading with distance.
function pathBeyondLead(cut,far,on=3,period=6){
 const start=cut+1,out=[];if(!(far>start+on))return out;
 for(let d=Math.ceil(start/period)*period;d<far-.5;d+=period)out.push([d,Math.min(d+on,far-.5),Math.max(.12,1-(d-start)/Math.max(1,far-start))]);
 return out;
}
function blindspotLevels(frames,index,time){
 const current=frames[index];if(!current?.valid||!current.roadSignals)return [0,0];
 return ['blindspotLeft','blindspotRight'].map(key=>{
  if(!motionAllowed())return current.roadSignals[key]?1:0;
  let start=index;while(start>0&&time-frames[start].t<1.2)start--;
  let level=frames[start].roadSignals?.[key]?1:0;
  for(let i=start+1;i<=index;i++){
   const dt=Math.max(0,frames[i].t-frames[i-1].t),target=frames[i].roadSignals?.[key]?1:0;
   level=target+(level-target)*Math.exp(-dt/.15);
  }
  return level<.01?0:level>.99?1:level;
 });
}
// Slot transitions use log time: pause/seek/replay cannot leave a stale animation behind.
// New detections rise from the ground; a car that moves to another slot (e.g. FF -> LF on a lane change) slides
// there instead of fading out and rising again; positions glide between 20 Hz samples. A missing sample dims the
// box at once so brief dropouts stay visible. The "부드러운 움직임" setting turns the motion off.
const CCNC_SLOTS=['LF','FF','RF'];
// ADRV_0x162 DETECT (opendbc CCNC_0x162 *_DETECT): the cluster's grey/white shape pairs. 5/6 truck, 7/8 person,
// 9/10 bicycle, 11/12 motorcycle, anything else a car. Shape: [length m, width m, height as a multiple of the 차량 박스
// 높이 setting (a car), truck]. Person, bicycle and motorcycle follow the Euro NCAP / ISO 19206 test targets with a rider
// where there is one: about 0.6 x 0.6 x 1.75 m, 1.8 x 0.6 x 1.75 m and 2.2 x 0.8 x 1.5 m at the default 1.3 m.
// The box (not its ground arc or label) takes the class colour: amber trucks, soft pink people, soft lime two-wheelers;
// cars keep the slot colour. The tint goes last in the shape as premultiplied RGB and its weight, so it eases with the size.
const CCNC_TINTS={truck:'#ffaa24',person:'#ff9ac6',bicycle:'#b6e86a',motorcycle:'#b6e86a'};
const ccncTint=kind=>{const hex=CCNC_TINTS[kind];return hex?[...[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)),1]:[0,0,0,0]};
const CCNC_SHAPES=Object.fromEntries(Object.entries({car:[CCNC_CAR_LENGTH,CCNC_CAR_WIDTH,1,0],truck:[8,2.3,2,1],person:[.6,.6,1.35,0],bicycle:[1.8,.6,1.35,0],motorcycle:[2.2,.8,1.15,0]}).map(([kind,shape])=>[kind,[...shape,...ccncTint(kind)]]));
const CCNC_KINDS={5:'truck',6:'truck',7:'person',8:'person',9:'bicycle',10:'bicycle',11:'motorcycle',12:'motorcycle'};
const ccncShape=target=>CCNC_SHAPES[CCNC_KINDS[target.detect]??'car'];
const CCNC_SHAPE_RANGE=CCNC_SHAPES.car.map((_,j)=>{const values=Object.values(CCNC_SHAPES).map(shape=>shape[j]);return [Math.min(...values),Math.max(...values)]});
function ccncSmoothMotion(){return motionAllowed()&&document.getElementById('ccncMotion')?.checked!==false}
function mixColor(a,b,k){
 const parse=c=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16)),[x,y]=[parse(a),parse(b)];
 return '#'+x.map((v,i)=>Math.round(v+(y[i]-v)*k).toString(16).padStart(2,'0')).join('');
}
// Model samples are nominally 50 ms apart. A skipped sample is a break even inside the 160 ms visibility window.
function continuousSamples(a,b){
 return a?.valid&&b?.valid&&b.t>a.t&&b.t-a.t<.08&&a.segment===b.segment&&a.segmentId===b.segmentId&&
  (!Number.isInteger(a.id)||!Number.isInteger(b.id)||b.id===a.id||b.id===a.id+1);
}
function sameVehicle(a,b){
 if(!a||!b||a.trackId!==b.trackId||a.source!==b.source||a.group!==b.group||a.radar!==b.radar)return false;
 // CCNC has no track IDs. Require the same slot and detection class as well as close positions.
 if(a.slot||b.slot){
  if(!a.slot||a.slot!==b.slot||a.detect!==b.detect)return false;
 }else if(!Number.isInteger(a.trackId)||a.trackId<0)return false;
 const y=target=>Number.isFinite(target.y)?target.y:Number.isFinite(target.yRel)?-target.yRel:NaN;
 return Number.isFinite(a.x)&&Number.isFinite(b.x)&&Math.abs(a.x-b.x)<=3&&Math.abs(y(a)-y(b))<=1;
}
function lerpBox(a,b,k){return a.map((p,i)=>p.map((v,j)=>v+(b[i][j]-v)*k))}
function ccncBoxTransitions(frames,index,time){
 const current=frames[index];if(!current?.valid)return [];
 // overlap: the old slot may still be sent for a moment after the new one starts.
 const rise=.45,slide=.3,fade=.6,overlap=.3,morph=.3,motion=ccncSmoothMotion();
 const find=(i,slot)=>{
  const frame=frames[i];if(!frame?.valid||!Array.isArray(frame.ccncTargets))return null;
  const targetIndex=frame.ccncTargets.findIndex(target=>target.slot===slot),target=frame.ccncTargets[targetIndex];
  if(!target)return null;
  const marker=frame.overlay?.markers?.find(marker=>marker.kind==='ccnc'&&marker.index===targetIndex);
  return target&&marker?.box?.length===8?{target,marker}:null;
 };
 const connected=i=>continuousSamples(frames[i-1],frames[i]);
 const ease=value=>{const p=Math.max(0,Math.min(1,value));return p*p*(3-2*p)};
 // The cluster message has no ID, so cars are followed by position: from one sample to the next a car moves
 // a few metres at most (more across a dropout); a different slot may differ by up to a lane sideways.
 const near=(a,b,dt)=>Math.abs(a.target.x-b.target.x)<=3+8*dt&&Math.abs((a.target.yRel??-a.target.y)-(b.target.yRel??-b.target.y))<=4;
 // Where the car shown in `slot` at sample i was just before: the same slot ('same'), another slot it moved
 // from ('other', e.g. FF -> LF while FF may already show the next car), nothing (a new car), or the log start.
 const origin=(i,slot)=>{
  const entry=find(i,slot);if(!connected(i))return {kind:'boundary'};
  let sameSeen=false;
  for(let j=i-1;j>=0&&connected(j+1)&&frames[i].t-frames[j].t<=fade;j--){
   const dt=frames[i].t-frames[j].t,same=find(j,slot);
   if(same&&!sameSeen){sameSeen=true;if(near(same,entry,dt))return {kind:'same',index:j}}
   for(const other of CCNC_SLOTS){
    if(other===slot)continue;const previous=find(j,other);if(!previous||!near(previous,entry,dt))continue;
    // That car must have left its slot: the slot is empty now or soon (both may be sent for a moment),
    // or it already shows another car.
    let left=false;
    for(let k=i;frames[k]?.valid&&frames[k].t-frames[i].t<=overlap&&(k===i||connected(k));k++){
     const now=find(k,other);if(!now||!near(previous,now,frames[k].t-frames[j].t)){left=true;break}
    }
    if(left)return {kind:'other',index:j,slot:other,...previous};
   }
   if(sameSeen)return {kind:'new'};
  }
  return {kind:'new'};
 };
 // First sample of the car's run in this slot (bridging dropouts) and where it came from; limited lookback.
 const runOf=(i,slot,limit)=>{
  let start=i,from=origin(i,slot);
  while(from.kind==='same'&&frames[i].t-frames[from.index].t<=limit){start=from.index;from=origin(start,slot)}
  return {start,from:from.kind==='same'?{kind:'boundary'}:from};
 };
 // Ease each recent class change along the same car's history, including across a slot handoff.
 // Overlapping changes add their remaining offsets, so a reversal starts at the current shape.
 const shapeAt=(i,slot,entry,at)=>{
  let type=ccncShape(entry.target),amount=[...type];
  while(at-frames[i].t<morph){
   const from=origin(i,slot);
   if(from.kind!=='same'&&from.kind!=='other')break;
   const previous=ccncShape(from.target??find(from.index,slot).target),k=1-ease((at-frames[i].t)/morph);
   amount=amount.map((v,j)=>v+(previous[j]-type[j])*k);
   type=previous;i=from.index;slot=from.slot??slot;
  }
  return amount.map((v,j)=>Math.max(CCNC_SHAPE_RANGE[j][0],Math.min(CCNC_SHAPE_RANGE[j][1],v)));
 };
 // A car that moved to another slot is drawn there only: its old slot neither lingers nor fades out.
 const movedAway=(slot,source)=>{
  for(const other of CCNC_SLOTS){
   if(other===slot||!find(index,other))continue;
   const run=runOf(index,other,fade+overlap+slide);
   if(run.from.kind!=='other'||run.from.slot!==slot||run.start>index)continue;
   // Still the same car in the old slot (or its fading copy), not a new car that has arrived there since.
   if(source<run.start||near(find(source,slot),run.from,Math.abs(frames[source].t-frames[run.from.index].t)))return true;
  }
  return false;
 };
 const entries=[];
 for(const slot of CCNC_SLOTS){
  let source=index,entry=find(source,slot);
  if(!entry&&motion)while(connected(source)&&time-frames[source].t<fade){
   entry=find(--source,slot);if(entry)break;
  }
  if(!entry)continue;
  const fading=source!==index;
  if(motion&&movedAway(slot,source))continue;
  // A missing sample is shown at once as a clear dip (40%), then the box fades out.
  const alpha=fading?.4*(1-ease((time-frames[source+1].t)/fade)):1;
  if(alpha<=0)continue;
  const type=ccncShape(entry.target);
  let height=1,marker=entry.marker,color=ccncTargetColor(entry.target),shape=type,animated=fading,shift=null;
  if(motion){
   const appearTime=fading?frames[source+1].t:time,run=runOf(source,slot,Math.max(rise,slide));
   shape=shapeAt(source,slot,entry,appearTime);
   animated||=shape.some((v,j)=>v!==type[j]);
   // Glide between this sample and the next one while playing.
   if(!fading){
    const before=time<frames[index].t?index-1:index,after=before+1;
    const a=before===index?entry:find(before,slot),b=after===index?entry:find(after,slot);
    if(a&&b&&continuousSamples(frames[before],frames[after])&&sameVehicle(a.target,b.target)){
     const k=Math.max(0,Math.min(1,(time-frames[before].t)/(frames[after].t-frames[before].t)));
     if(k>0&&k<1){marker={...marker,box:lerpBox(a.marker.box,b.marker.box,k)};animated=true}
    }
   }
   // A target already present at a log boundary is not a new detection.
   if(run.from.kind!=='boundary'){
    const since=appearTime-frames[run.start].t,from=run.from;
    if(from.kind==='other'){
     const k=ease(since/slide);
     if(k<1){marker={...marker,box:lerpBox(from.marker.box,marker.box,k)};color=mixColor(ccncTargetColor(from.target),color,k);animated=true;shift={slot:from.slot,k,x:from.target.x,index:from.index}}
    }else{height=ease(since/rise);if(height<1)animated=true}
   }
  }
  const [length,width,heightScale,truck,r,g,b,tint]=shape;
  const boxColor=tint>0?'#'+[r,g,b].map((v,i)=>Math.round(parseInt(color.slice(1+2*i,3+2*i),16)*(1-tint)+v).toString(16).padStart(2,'0')).join(''):color;
  entries.push({...entry,marker,color,boxColor,height,alpha,animated,shift,truck,length,width,heightScale});  // shift: sliding in from another slot (k 0..1)
 }
 return entries;
}
function horizontalTargetLine(points){
 if(points?.length!==2||!points.every(p=>p?.length===2&&p.every(Number.isFinite)))return null;
 const y=(points[0][1]+points[1][1])/2;
 return points.map(p=>[p[0],y]);
}
function targetSectionPoints(section,width=modelPathWidth){
 if(!section?.every(p=>p?.length===3&&p.every(Number.isFinite)))return null;
 const [center,side]=section,points=[-1,1].map(sign=>center.map((v,k)=>v+sign*width/2*side[k]));
 return points.every(p=>p[2]>.1)?horizontalTargetLine(points.map(p=>[p[0]/p[2],p[1]/p[2]])):null;
}
function targetBrakeLevel(frames,index){
 const current=frames[index];if(!current?.valid||!Number.isFinite(current.roadSignals?.acceleration))return 0;
 let sum=0,weights=0;
 for(let i=index;i>=0;i--){
  const frame=frames[i],age=current.t-frame.t;if(age>.25||!frame.valid||!Number.isFinite(frame.roadSignals?.acceleration))break;
  const weight=1-age/.3;sum+=Math.max(0,-frame.roadSignals.acceleration)*weight;weights+=weight;
 }
 return Math.min(1,sum/weights/3);
}
function targetGradient(ctx,a,b,color){
 const gradient=ctx.createLinearGradient(...a,...b);
 for(const [position,alpha] of [[0,'00'],[.18,'cc'],[.5,'ff'],[.82,'cc'],[1,'00']])gradient.addColorStop(position,color+alpha);
 return gradient;
}
function paintTargetLine(ctx,a,b,color,glow=false){
 ctx.save();ctx.strokeStyle=targetGradient(ctx,a,b,color);ctx.lineWidth=glow?3:2;ctx.setLineDash([]);ctx.lineCap='round';
 if(glow){ctx.shadowColor=color;ctx.shadowBlur=7}
 ctx.beginPath();ctx.moveTo(...a);ctx.lineTo(...b);ctx.stroke();ctx.restore();
}
function ccncTargetColor(target){return target?.slot==='FF'?'#8deeff':'#4aaaff'}
function hudLabel(ctx,text,x,y,color,left=4,right=ctx.canvas.clientWidth||ctx.canvas.width,background=true){
 ctx.save();const opacity=ctx.globalAlpha;ctx.font='600 11px "Pretendard Variable", system-ui';ctx.textAlign='center';ctx.textBaseline='middle';ctx.shadowBlur=0;
 const width=ctx.measureText(text).width+18,height=23;
 x=Math.max(left+width/2,Math.min(right-width/2,x));y=Math.max(height/2+4,y);
 if(background){ctx.beginPath();ctx.roundRect(x-width/2,y-height/2,width,height,5);ctx.globalAlpha=.7*opacity;ctx.fillStyle='#071b2d';ctx.fill();
 ctx.strokeStyle=color;ctx.lineWidth=.7;ctx.globalAlpha=.65*opacity;ctx.stroke()}ctx.fillStyle=color;ctx.globalAlpha=opacity;ctx.fillText(text,x,y);ctx.restore();
}
// Smooth, repeatable irregular movement along the road; never randomize each frame.
function blindspotStreakPosition(index,time,count=10){
 const base=(index+1)/(count+1),amplitude=Math.min(.10,base*.8,(1-base)*.8),phase=index*2.39996;
 return base+amplitude*(.65*Math.sin(time*(.75+index*.037)+phase)+.35*Math.sin(time*.43+phase*1.7));
}
function paintBlindspotEdge(ctx,w,h,amount,side,time){
 if(amount<=0)return;
 ctx.save();
 const pulse=motionAllowed()?.88+.12*Math.sin(time*2):1;
 ctx.globalAlpha=amount*pulse;
 // An elliptical glow fades both toward the road and toward the top/bottom.
 ctx.translate(side?w:0,(h+22)/2);ctx.scale(Math.min(30,w*.06),Math.max(1,(h-30)/2));
 const glow=ctx.createRadialGradient(0,0,0,0,0,1);
 glow.addColorStop(0,'#ffce55b0');glow.addColorStop(.25,'#ffc53675');glow.addColorStop(.65,'#ffbd2928');glow.addColorStop(1,'#ffbd2900');
 ctx.fillStyle=glow;ctx.fillRect(side?-1:0,-1,1,2);ctx.restore();
 ctx.save();ctx.globalAlpha=amount*pulse;
 const rim=ctx.createLinearGradient(0,22,0,h-8);
 rim.addColorStop(0,'#ffda7000');rim.addColorStop(.15,'#ffda70b0');rim.addColorStop(.5,'#ffe59be6');rim.addColorStop(.85,'#ffda70b0');rim.addColorStop(1,'#ffda7000');
 ctx.fillStyle=rim;ctx.fillRect(side?w-2:0,22,2,Math.max(0,h-30));ctx.restore();
}

function paintBlindspotWall(ctx,bottom,top,amount,time,glow=false){
 if(amount<=0)return;ctx.save();ctx.strokeStyle='#ffd367';ctx.lineWidth=.7;ctx.setLineDash([]);
 const grid=new Path2D(),rim=new Path2D(),base=new Path2D(),surface=new Path2D();
 // Fill each continuous wall once: per-segment gradients create visible broad bands.
 if(glow){
  let run=[];
  const flush=()=>{if(run.length>1){surface.moveTo(...bottom[run[0]]);for(const j of run.slice(1))surface.lineTo(...bottom[j]);for(const j of run.slice().reverse())surface.lineTo(...top[j]);surface.closePath()}run=[]};
  for(let j=0;j<bottom.length;j++){if(bottom[j]&&top[j])run.push(j);else flush()}flush();
  const points=bottom.concat(top).filter(Boolean);
  if(points.length){const ys=points.map(p=>p[1]),gradient=ctx.createLinearGradient(0,Math.min(...ys),0,Math.max(...ys)+1);gradient.addColorStop(0,'#ffc94718');gradient.addColorStop(.55,'#ffcd4930');gradient.addColorStop(1,'#ffb92852');ctx.fillStyle=gradient;ctx.globalAlpha=amount;ctx.fill(surface)}
 }
 for(let i=1;i<bottom.length;i++){
  const a=bottom[i-1],b=bottom[i],c=top[i],d=top[i-1];if(!a||!b||!c||!d)continue;
  if(!glow){const gradient=ctx.createLinearGradient(a[0],a[1],d[0],d[1]);gradient.addColorStop(0,glow?'#e99b286e':'#ffbd3840');gradient.addColorStop(.45,glow?'#b9792938':'#ffd84d18');gradient.addColorStop(1,glow?'#ffd65a45':'#ffdd5510');ctx.fillStyle=gradient;
  ctx.beginPath();[a,b,c,d].forEach((p,j)=>j?ctx.lineTo(...p):ctx.moveTo(...p));ctx.closePath();ctx.globalAlpha=amount;ctx.fill()}
  if(!glow){grid.moveTo(...a);grid.lineTo(...d)}
  if(!glow)for(const ratio of [.25,.5,.75]){grid.moveTo(a[0]+(d[0]-a[0])*ratio,a[1]+(d[1]-a[1])*ratio);grid.lineTo(b[0]+(c[0]-b[0])*ratio,b[1]+(c[1]-b[1])*ratio)}
  for(const [p,q] of [[a,b],[d,c]]){rim.moveTo(...p);rim.lineTo(...q)}
  base.moveTo(...a);base.lineTo(...b);
  if(i===1||!bottom[i-2]||!top[i-2]){rim.moveTo(...a);rim.lineTo(...d)}
  if(i===bottom.length-1||!bottom[i+1]||!top[i+1]){rim.moveTo(...b);rim.lineTo(...c)}
 }
 if(!glow){ctx.globalAlpha=amount*.3;ctx.stroke(grid)}
 if(glow){
  const clock=motionAllowed()?time:0;
  const at=(points,position)=>{const x=position*(points.length-1),i=Math.min(points.length-2,Math.floor(x)),a=points[i],b=points[i+1];return a&&b?a.map((v,k)=>v+(b[k]-v)*(x-i)):null};
  for(let i=0;i<64;i++){
   const position=blindspotStreakPosition(i,clock,64),a=at(bottom,position),b=at(top,position);if(!a||!b)continue;
   const lit=i%2===0,strong=i%8===0;
   ctx.beginPath();ctx.moveTo(...a);ctx.lineTo(...b);
   if(strong){ctx.strokeStyle='#ffc64b';ctx.lineWidth=2.5;ctx.globalAlpha=amount*.16;ctx.shadowColor='#ffc13e';ctx.shadowBlur=5;ctx.stroke()}
   ctx.strokeStyle=strong?'#ffe9a0':'#ffd368';ctx.lineWidth=strong?1.2:(lit?.7:.45);ctx.globalAlpha=amount*(strong?.8:(lit?.32:.12)+.08*(.5+.5*Math.sin(clock*.65+i*1.7)));ctx.shadowColor='#ffc83d';ctx.shadowBlur=lit?2:0;
   ctx.stroke();ctx.shadowBlur=0;
  }
  // Perimeter styling is independent of the thin moving vertical streaks.
  ctx.strokeStyle='#ffbc35';ctx.lineWidth=5;ctx.globalAlpha=amount*.22;ctx.shadowColor='#ffc13e';ctx.shadowBlur=10;ctx.stroke(rim);
  ctx.lineWidth=7;ctx.globalAlpha=amount*.25;ctx.shadowBlur=14;ctx.stroke(base);
  ctx.lineWidth=2;ctx.globalAlpha=amount*.9;ctx.shadowBlur=5;ctx.stroke(base);
 }
 ctx.strokeStyle='#ffe18a';ctx.lineWidth=glow?1.8:1.4;ctx.globalAlpha=amount*.95;ctx.shadowColor='#ffc83d';ctx.shadowBlur=glow?4:0;ctx.stroke(rim);ctx.restore();
}

let modelPathWidth=1.86;
try{const saved=localStorage.getItem('roadviewer-path-width');if(saved!==null&&Number.isFinite(Number(saved)))modelPathWidth=Math.max(1,Math.min(3,Number(saved)))}catch{}
const GEAR_LETTERS={park:'P',reverse:'R',neutral:'N',drive:'D',sport:'S',low:'L',brake:'B',eco:'E',manumatic:'M'};
function renderDriveHud(frame,available){
 const hud=$('videoDriveHud');
 hud.hidden=!available||$('videoOverlayToggle').getAttribute('aria-pressed')!=='true';
 if(hud.hidden)return;
 const chip=$('videoGap'),gap=$('gapLevel').checked&&[1,2,3,4].includes(frame.gap)?frame.gap:0;
 chip.hidden=!gap;
 if(gap){
  const mode=String(frame.drivingMode??0);
  if(chip.dataset.drivingMode!==mode)chip.dataset.drivingMode=mode;
  if(chip.dataset.level!==String(gap)){chip.dataset.level=gap;chip.title=`차간 거리 ${gap}단계 (4단계 중)`;chip.setAttribute('aria-label',chip.title);[...chip.children].forEach((cell,i)=>cell.classList.toggle('is-on',i<gap))}
 }
 const gear=$('videoGear'),ev=$('videoEv');
 gear.hidden=data.gearAvailable!==true;
 ev.hidden=data.evModeAvailable!==true;
 $('videoGearRow').hidden=gear.hidden&&ev.hidden;
 if(!gear.hidden){
  const letter=Object.hasOwn(GEAR_LETTERS,frame.gearShifter)?GEAR_LETTERS[frame.gearShifter]:'';
  const stepText=['D','S','M'].includes(letter)&&frame.gearStep>=1?String(frame.gearStep):'';
  const label=letter?`기어 ${letter}${stepText}`:'기어 확인 불가';
  if(gear.getAttribute('aria-label')!==label){
   const slot=['P','R','N'].includes(letter)?letter:letter?'D':'';
   gear.dataset.position=slot;
   $('videoGearLetter').textContent=slot==='D'?letter:'D';$('videoGearStep').textContent=stepText.slice(0,2);
   gear.setAttribute('aria-label',label);
  }
 }
 const active=String(frame.evModeValid===true&&frame.evModeActive===true);
 if(!ev.hidden&&ev.dataset.active!==active){
  ev.dataset.active=active;ev.setAttribute('aria-label',`EV 모드 ${active==='true'?'켜짐':'꺼짐'}`);
 }
}
function fcwSpanAt(time){
 const events=data?.fcwEvents;if(!Array.isArray(events)||!Number.isFinite(time))return null;
 return events.find(ev=>time>=ev.start-.025&&time<=ev.end+.025)||null;
}
function fcwLabelParts(alert,span){
 const t1=alert?.text1||span?.alertText1||'',t2=alert?.text2||span?.alertText2||'';
 if(t1&&t2)return {title:`${t1} · ${t2}`,sub:'FCW'};
 if(t1)return {title:t1,sub:'FCW'};
 return {title:'브레이크! · 추돌 위험',sub:'FCW'};
}
function sizeFcwAmbient(){
 const stage=$('videoStage'),ambient=$('videoFcwAmbient');
 if(!stage||!ambient)return;
 const w=stage.clientWidth,h=stage.clientHeight;
 if(!(w>0&&h>0))return;
 ambient.style.setProperty('--fcw-grad',Math.min(h*.14,w*.25).toFixed(2)+'px');
 ambient.style.setProperty('--fcw-beam',Math.min(5,Math.max(1,h*.004)).toFixed(2)+'px');
}
// The banner stays centred on the stage. If the centred box would hit the corner minimap, it moves down to the first gap
// below the minimap or the drive HUD instead of sliding sideways; with no such gap it stays on top (z-index above the map).
function placeFcwBanner(){
 const el=$('videoFcw'),map=$('videoMap'),rl=$('roadLimitHud');
 if(!el||el.hidden)return;
 el.style.removeProperty('--fcw-top');
 const mapActive=map&&!map.hidden&&!map.classList.contains('is-large')&&!map.classList.contains('no-room');
 const rlActive=rl&&!rl.hidden;
 if(!mapActive&&!rlActive)return;
 const box=e=>{if(!e||e.hidden)return null;const r=e.getBoundingClientRect();return r.width>0&&r.height>0?r:null};
 const b=el.getBoundingClientRect(),stage=el.offsetParent.getBoundingClientRect();
 const obstacles=[mapActive?box(map):null,rlActive?box(rl):null,box($('videoDriveHud'))].filter(r=>r&&r.right>b.left&&r.left<b.right);
 const clear=top=>top+b.height<=stage.bottom-8&&obstacles.every(r=>top>=r.bottom||top+b.height<=r.top);
 if(clear(b.top))return;
 const top=obstacles.map(r=>r.bottom+8).sort((x,y)=>x-y).find(clear);
 if(top!=null)el.style.setProperty('--fcw-top',Math.ceil(top-stage.top)+'px');
}
{const stage=$('videoStage');if(stage&&typeof ResizeObserver!=='undefined')new ResizeObserver(()=>{sizeFcwAmbient();placeFcwBanner()}).observe(stage)}
function renderFcwTimeline(){
 const markers=$('fcwMarkers'),legend=$('legendFcw'),summary=$('fcwSummary');
 markers.replaceChildren();summary.replaceChildren();
 const events=Array.isArray(data?.fcwEvents)?data.fcwEvents:[],duration=data?.duration;
 legend.hidden=!events.length;
 summary.hidden=!events.length;
 if(!events.length||!(duration>0))return;
 const label=document.createElement('span');label.className='fcw-summary-label';label.textContent=`전방 충돌 경고 · FCW ${events.length}건`;summary.append(label);
 for(const ev of events){
  const a=Math.max(0,Math.min(duration,ev.start)),b=Math.max(a,Math.min(duration,ev.end));
  const parts=fcwLabelParts(null,ev),dur=Math.max(0,b-a),detail=`${clock(a)} · ${parts.title}${dur>=.05?` (${dur.toFixed(1)}s)`:''}`;
  const marker=document.createElement('button');marker.type='button';marker.className='fcw-marker';
  marker.style.left=(a/duration*100)+'%';marker.style.width=((b-a)/duration*100)+'%';
  marker.title=detail;marker.setAttribute('aria-label',`FCW 경고 ${detail}`);
  marker.onclick=()=>{if(!data||loading)return;setTime(ev.start);last=performance.now()};
  markers.append(marker);
  const jump=document.createElement('button');jump.type='button';jump.className='fcw-jump';
  jump.textContent=`${clock(a)}${dur>=.05?` · ${dur.toFixed(1)}s`:''}${ev.alertText1?` · ${ev.alertText1}`:''}`;
  jump.title=`${detail} 시점으로 이동`;jump.setAttribute('aria-label',jump.title);
  jump.onclick=()=>{if(!data||loading)return;setTime(ev.start);last=performance.now()};
  summary.append(jump);
 }
}
const ROAD_CAM_LABELS={fixed:'고정',signal:'신호',mobile:'이동',box:'박스',rear:'후면',rearSignal:'후면신호'};
let lastRoadLimitKey='hidden';
function formatRoadLimitDist(m){
 return m>=1000?(m/1000).toFixed(1)+'km':Math.round(m)+'m';
}
function renderRoadLimitHud(frame,available){
 const el=$('roadLimitHud');
 if(!el)return;
 const rl=available&&frame&&typeof frame.roadLimit==='object'?frame.roadLimit:null;
 let kind='',limitText='',sub='',over=false,label='';
 if(rl){
  const limit=Number.isFinite(rl.limit)&&rl.limit>0?Math.round(rl.limit):null;
  const distM=Number.isFinite(rl.distM)&&rl.distM>1.5?Math.round(rl.distM):null;
  if(rl.section===true){
   kind='section';
   limitText=limit?String(limit):'구간';
   const avg=Number.isFinite(rl.avgKph)&&rl.avgKph>0?Math.round(rl.avgKph):null;
   over=!!(limit&&avg&&avg>limit);
   if(avg!=null&&distM!=null)sub=`평균 ${avg} · ${formatRoadLimitDist(distM)}`;
   else if(avg!=null)sub=`평균 ${avg}`;
   else if(distM!=null)sub=`구간 · ${formatRoadLimitDist(distM)}`;
   else sub='구간단속';
   label=`구간단속${limit?` 제한 ${limit}km/h`:''}${avg!=null?` 평균 ${avg}km/h`:''}${distM!=null?` 남은 거리 ${formatRoadLimitDist(distM)}`:''}`;
  }else if(rl.schoolZone===true){
   kind='school-zone';
   const szLimit=limit??30;
   limitText=String(szLimit);
   sub='보호구역';
   label=`어린이 보호구역 제한 ${szLimit}km/h`;
  }else if(limit!=null){
   kind='camera';
   limitText=String(limit);
   const cam=ROAD_CAM_LABELS[rl.camType]||'';
   if(cam&&distM!=null)sub=`${cam} · ${formatRoadLimitDist(distM)}`;
   else if(distM!=null)sub=formatRoadLimitDist(distM);
   else if(cam)sub=cam;
   else sub='단속';
   label=`단속카메라 제한 ${limit}km/h${sub?` · ${sub}`:''}`;
  }
 }
 const key=kind?`${kind}|${limitText}|${sub}|${over?1:0}`:'hidden';
 if(key===lastRoadLimitKey)return;
 lastRoadLimitKey=key;
 if(!kind){
  el.hidden=true;
  delete el.dataset.kind;
  delete el.dataset.over;
  delete $('roadLimitSign')?.dataset.digits;
  return;
 }
 el.hidden=false;
 el.dataset.kind=kind;
 if(over)el.dataset.over='true';else delete el.dataset.over;
 const signEl=$('roadLimitSign');
 if(signEl){
  if(limitText.length>=3)signEl.dataset.digits='3';
  else delete signEl.dataset.digits;
 }
 $('roadLimitValue').textContent=limitText;
 const subEl=$('roadLimitSub');
 subEl.textContent=sub;
 subEl.hidden=!sub;
 el.setAttribute('aria-label',label);
 if(!$('videoFcw')?.hidden)placeFcwBanner();
}
function renderFcwHud(frame,available){
 const el=$('videoFcw'),ambient=$('videoFcwAmbient');
 const span=available?fcwSpanAt(frame.t):null;
 const active=available&&(frame.fcw===true||!!span);
 // Writing the same value again still wakes the robot face's observer, which would lay the page out every frame.
 if(el.hidden!==!active)el.hidden=!active;
 if(ambient){
  if(active)sizeFcwAmbient();
  ambient.classList.toggle('is-active',active);
  if(active)ambient.dataset.active='true';
  else delete ambient.dataset.active;
 }
 if(!active){delete el.dataset.fcwActive;return}
 const parts=fcwLabelParts(frame.fcwAlert,span);
 const titleEl=$('videoFcwTitle'),subEl=$('videoFcwSub');
 if(titleEl.textContent!==parts.title)titleEl.textContent=parts.title;
 if(subEl.textContent!==parts.sub)subEl.textContent=parts.sub;
 el.dataset.fcwActive='true';
 el.setAttribute('aria-label',`${parts.title} (${parts.sub})`);
 placeFcwBanner();
}
// Interpolate only drawing coordinates. State, labels and the analysis panel stay on the nearest sample.
function overlayAt(frame,index,time){
 const other=data.frames[index+(time<frame.t?-1:1)];
 if(time===frame.t||!(time<frame.t?continuousSamples(other,frame):continuousSamples(frame,other)))return frame;
 const k=(time-frame.t)/(other.t-frame.t);
 if(!(k>0&&k<1))return frame;
 const a=frame.overlay,b=other.overlay;
 if(!a||!b||a.wide!==b.wide)return frame;
 const mix=(x,y)=>{
  if(Array.isArray(x)){
   if(!Array.isArray(y)||x.length!==y.length)return x;
   return x.map((v,i)=>mix(v,y[i]));
  }
  return Number.isFinite(x)&&Number.isFinite(y)?x+(y-x)*k:x;
 };
 // Preserve the lazy geometry getters: disabled layers should cost nothing to project.
 const overlay=Object.create(a);
 const blend=key=>Object.defineProperty(overlay,key,{configurable:true,get(){
  const value=mix(a[key],b[key]);
  Object.defineProperty(overlay,key,{value});
  return value;
 }});
 for(const key of ['lanes','edges','laneBands','edgeBands','path','pathX','pathProjection','pathSides','blindspotX','blindspotPaths','heightDirection'])blend(key);
 // A new dash enters at the phase wrap, shifting the indices of the whole row.
 if(Math.abs(laneDashPhase(frame)-laneDashPhase(other))<(LANE_DASH+LANE_GAP)/2)blend('laneDashBands');
 const out={...frame,overlay,odometer:mix(frame.odometer,other.odometer)};
 const road=frame.ccncRoad,nextRoad=other.ccncRoad;
 const front=frame.ccncTargets?.find(c=>c.slot==='FF'),nextFront=other.ccncTargets?.find(c=>c.slot==='FF');
 const sameFront=sameVehicle(front,nextFront);
 if(sameFront&&ccncSmoothMotion())out.ccncTargets=frame.ccncTargets.map(c=>c===front?{...c,x:mix(c.x,nextFront.x)}:c);
 if(sameFront&&[1,3].includes(road?.target)&&road.target===nextRoad?.target&&road.distance>0&&nextRoad.distance>0&&
    road.distance<204.6&&nextRoad.distance<204.6&&Math.abs(road.distance-nextRoad.distance)<=3){
  blend('targetLine');blend('targetSections');
  out.ccncRoad={...road,distance:mix(road.distance,nextRoad.distance)};
 }
 const rawVisible=frame.liveTracksValid&&other.liveTracksValid&&checked('liveTracks');
 const markers=(a.markers||[]).map(marker=>{
  const {kind,index:i}=marker;
  // Untracked model leads have no stable identity. CCNC boxes have their own motion setting and history.
  const key={raw:'liveTracks',radar:'radarTargets',selected:'selected'}[kind];
  if(!key||kind==='raw'&&!rawVisible)return marker;
  const selected=kind==='selected',target=selected?frame.selected:frame[key]?.[i];
  const candidates=selected?[other.selected]:other[key];
  const j=sameVehicle(target,candidates?.[i])?i:candidates?.findIndex(candidate=>sameVehicle(target,candidate))??-1;
  if(j<0)return marker;
  const next=b.markers?.find(m=>m.kind===kind&&m.index===j);
  if(!next)return marker;
  return {...marker,point:mix(marker.point,next.point),projection:mix(marker.projection,next.projection)};
 });
 Object.defineProperty(overlay,'markers',{value:markers});
 return out;
}
let renderedFrame='',telemetryAt=-Infinity;
let overlayTime=-Infinity,rawOverlay=null;
// The canvas observer and explicit renders refresh CSS pixels. DPR can change independently.
let roadWidth=0,roadHeight=0;
const observeRoad=typeof ResizeObserver!=='undefined';
function render(lazy){
 // Playback (lazy) updates the vehicle graphs at most 30 times a second, whatever the display rate.
 {const at=performance.now();if(lazy!==true||at-telemetryAt>=1000/30-1){telemetryAt=at;window.renderTelemetry?.()}}
 if(!data)return;
 const f=data.frames[idx],available=frameAvailable(f),valid=f.valid&&available;
 const frameKey=`${idx}|${available}|${v.hidden}`,repeat=lazy===true&&frameKey===renderedFrame;
 const smooth=valid&&!v.hidden&&$('videoOverlayToggle').getAttribute('aria-pressed')==='true';
 if(smooth){
  // Paint every advancing pose. Skipping even one intermediate pose makes
  // moving lane lines and vehicle markers hold, then jump on the next tick.
  if(repeat&&t===overlayTime)return;
  const pose=overlayAt(f,idx,t);
  // Across a gap there is no second sample to blend with. Keep animations alive
  // without repainting the whole unchanged scene on every tick.
  if(repeat&&pose===rawOverlay){window.renderVideoOverlayMotion?.();return}
  rawOverlay=pose===f?f:null;
  window.renderVideoOverlay?.(pose,available);
  overlayTime=t;
 }else if(!repeat)window.renderVideoOverlay?.(f,available);
 else window.renderVideoOverlayMotion?.();
 // The road map, tables and HUD only need a redraw when the nearest model sample changes.
 if(repeat)return;
 renderedFrame=frameKey;
 const rawVisible=available&&f.liveTracksValid;
 const rawTargets=rawVisible?(f.liveTracks||[]).filter(target=>!checked('hideScc')||String(target.source).toLowerCase()!=='scc'):[];
 if(document.fullscreenElement!==v.closest('.camera-panel')&&roadShown()){
 if(lazy!==true||!observeRoad||!roadWidth||!roadHeight){roadWidth=canvas.clientWidth;roadHeight=canvas.clientHeight}
 const w=roadWidth,h=roadHeight,dpr=devicePixelRatio||1;if(canvas.width!==Math.round(w*dpr)||canvas.height!==Math.round(h*dpr)){canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr)}ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);
 const range=Number($('range').value),rear=checked('rearView')?({25:5,50:10,80:20}[range]||0):0,bottom=h-48,scale=(h-78)/(range+rear),lateral=Number($('lateralRange').value),manualLateral=Number.isFinite(lateral)&&lateral>0,cx=manualLateral?(38+w-12)/2:w/2,cy=bottom-rear*scale;
 const lateralScale=manualLateral?(w-50)/(2*lateral):scale;
 const X=y=>cx+y*lateralScale,Y=x=>cy-x*scale;
 ctx.font='11px "Pretendard Variable", system-ui';ctx.lineWidth=1;ctx.strokeStyle=mapInk('grid');ctx.fillStyle=mapInk('text');
 if(rear){ctx.fillStyle=mapInk('rear');ctx.fillRect(38,cy,w-50,bottom-cy);ctx.fillStyle=mapInk('text')}
 for(const x of [...Array.from({length:rear/5},(_,i)=>-rear+i*5),...Array.from({length:Math.floor(range/10)+1},(_,i)=>i*10)]){ctx.beginPath();ctx.moveTo(38,Y(x));ctx.lineTo(w-12,Y(x));ctx.stroke();ctx.fillText(x+' m',5,Y(x)+4)}
 for(let y=manualLateral?-lateral:-Math.floor((w/2-40)/scale/5)*5;y<=(manualLateral?lateral:(w/2-20)/scale);y+=5){ctx.beginPath();ctx.moveTo(X(y),24);ctx.lineTo(X(y),bottom);ctx.stroke();ctx.textAlign='center';ctx.fillText(y,X(y),h-13)}ctx.textAlign='left';ctx.fillText('전방 x ↑',12,16);ctx.textAlign='right';ctx.fillText('좌우 y → (m)',w-10,16);ctx.textAlign='left';
 ctx.save();ctx.beginPath();ctx.rect(38,22,w-50,bottom-20);ctx.clip();
 const labels=[];
 const targetValue=(target,lateral)=>{
  if(checked('trackLabels'))return Number.isInteger(target.trackId)&&target.trackId>=0?String(target.trackId):'—';
  if(checked('yRelLabels'))return Number.isFinite(lateral)?lateral.toFixed(2)+'m':'—';
  if(checked('speedLabels')||checked('relativeSpeedLabels')){
   const ego=f.egoSpeedKph;
   const relative=Number.isFinite(target.vRel)?target.vRel*3.6:Number.isFinite(target.speedKph)&&Number.isFinite(ego)?target.speedKph-ego:null;
   const speed=Number.isFinite(target.speedKph)?target.speedKph:Number.isFinite(relative)&&Number.isFinite(ego)?ego+relative:null;
   const value=checked('relativeSpeedLabels')?relative:speed;
   return Number.isFinite(value)?(checked('relativeSpeedLabels')&&value>0?'+':'')+value.toFixed(1)+' km/h':'—';
  }
  return target.x<0?'후방 '+Math.abs(target.x).toFixed(1)+'m':target.x.toFixed(1)+'m';
 };
 // Labels are collected and drawn last, by priority: the followed lead (선택) and the FF car take their places first, so
 // crowded traffic can never push them out; every other label then gets the nearest free place, as many as fit.
 const pending=[];
 function annotate(text,x,y,color,side=1,priority=0){if(!checked('hideLabels'))pending.push({text,x,y,color,side,priority,order:pending.length})}
 function placeLabels(){
  pending.sort((a,b)=>b.priority-a.priority||a.order-b.order);
  for(const {text,x,y,color,side,priority} of pending)placeLabel(text,x,y,color,side);
 }
 function placeLabel(text,x,y,color,side){
  const lines=text.split('\n'),width=Math.max(...lines.map(line=>ctx.measureText(line).width)),height=lines.length*13;let box=null;
  for(const offset of [-8,12,-28,32,-48,52,-68,72]){
   const left=Math.max(42,Math.min(w-16-width,x+(side>0?12:-width-12))),top=Math.max(26,Math.min(bottom-height-3,y+offset));
   const next={left,top,right:left+width,bottom:top+height};
   if(!labels.some(b=>next.left<b.right+11&&next.right>b.left-11&&next.top<b.bottom+5&&next.bottom>b.top-5)){box=next;break}
  }
  if(!box)return;labels.push(box);ctx.fillStyle=mapInk('label');ctx.beginPath();ctx.roundRect(box.left-5,box.top-2,width+10,height+4,6);ctx.fill();ctx.fillStyle=color;ctx.textAlign='left';lines.forEach((line,i)=>ctx.fillText(line,box.left,box.top+10+i*13));
 }
 function path(points){ctx.beginPath();points.forEach(([x,y],i)=>i?ctx.lineTo(X(y),Y(x)):ctx.moveTo(X(y),Y(x)))}
 function line(points,color,dashed,alpha,width=2){path(points);ctx.strokeStyle=color;ctx.lineWidth=width;ctx.globalAlpha=alpha;ctx.setLineDash(dashed?[6,5]:[]);ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1}
 function vehicle(x,y,color,width=10,height=17,selected=false){
  ctx.save();ctx.fillStyle=color;ctx.strokeStyle=color;ctx.lineWidth=selected?1.5:1;
  // Only the selected lead (radarState leadOne, the car the controller follows) gets a soft halo: a faint outer ring under a core ellipse.
  if(selected){const a=ctx.globalAlpha;ctx.globalAlpha=a*.08;ctx.beginPath();ctx.ellipse(x,y,width*1.25,height*1.15,0,0,Math.PI*2);ctx.fill();ctx.globalAlpha=a*.2;ctx.beginPath();ctx.ellipse(x,y,width,height*.9,0,0,Math.PI*2);ctx.fill();ctx.globalAlpha=a}
  ctx.beginPath();ctx.roundRect(x-width/2,y-height/2,width,height,3);ctx.globalAlpha*=.75;ctx.fill();ctx.globalAlpha/=.75;ctx.stroke();
  ctx.fillStyle=mapInk('label');ctx.globalAlpha*=.65;ctx.beginPath();ctx.roundRect(x-width/2+2,y-height/2+3,width-4,3,1);ctx.fill();ctx.restore();
 }
 if(rear&&checked('lanes')){
  // Straight reference guides only: no invented curvature behind the camera's model.
  ctx.save();ctx.strokeStyle=mapInk('guide');ctx.globalAlpha=.45;ctx.lineWidth=1;ctx.setLineDash([3,6]);
  const guides=[0,1,2,3].map(i=>valid&&Number.isFinite(f.laneY0?.[i])?f.laneY0[i]:[-5.4,-1.8,1.8,5.4][i]);
  for(const y of guides){ctx.beginPath();ctx.moveTo(X(y),cy);ctx.lineTo(X(y),bottom);ctx.stroke()}
  ctx.restore();
 }
 if(valid){
  const screen=points=>(points||[]).map(p=>p?[X(p[1]),Y(p[0])]:null);
  // The recorded road edges bound the asphalt; use recorded outer lanes only when edges are absent.
  const roadSides=checked('edges')&&f.edges?.[0]?.length&&f.edges?.[1]?.length?f.edges:checked('lanes')&&f.lanes?.length>1?[f.lanes[0],f.lanes.at(-1)]:null;
  if(roadSides)paintBand(ctx,screen(roadSides[0]),screen(roadSides[1]),mapInk('asphalt'),1);
  if(checked('ccncRoad')){
   highlightBands(f.ccncRoad).forEach((color,i)=>{if(color)paintBand(ctx,screen(f.lanes[i]),screen(f.lanes[i+1]),tone(color),.1,.55)});
   const road=f.ccncRoad;
   if([1,3].includes(road?.target)&&road.distance>0&&road.distance<204.6&&road.distance<=range){
    const a=targetAt(f.lanes[1],road.distance),b=targetAt(f.lanes[2],road.distance);
    if(a&&b){const center=(a[1]+b[1])/2;paintTargetLine(ctx,[X(center-modelPathWidth/2),Y(road.distance)],[X(center+modelPathWidth/2),Y(road.distance)],tone(road.target===3?'#edf7ff':'#7be5ff'));if(checked('targetLabels'))hudLabel(ctx,`TARGET · ${road.distance.toFixed(1)} m`,X((a[1]+b[1])/2),Y(road.distance)-17,'#d9faff')}
   }
  }
  if(checked('modelPath')&&f.position?.length>1)paintBand(ctx,...ribbonEdges(screen(f.position),Math.max(5,1.8*lateralScale)),tone('#c4a5ff'),.16);
  if(checked('lanes')){
   if(f.lanes[1]?.length&&f.lanes[2]?.length){path([...f.lanes[1],...f.lanes[2].slice().reverse()]);ctx.closePath();ctx.fillStyle=mapInk('lane-fill');ctx.fill()}
   f.lanes.forEach((l,i)=>{
    const p=Number.isFinite(f.lp[i])?Math.max(0,Math.min(1,f.lp[i])):0,marking=laneMarkingStyle(f,i),color=tone(marking?.color||'#57d9b0');
    if(!marking){line(l,color,p<.5,p*.65,.6+.8*p);return}
    // Cluster code: solid stays solid; dashed uses the metre pattern of the video overlay; hidden is a faint trace.
    if(marking.type==='hidden'){line(l,color,true,.3,1);return}
    path(l);ctx.strokeStyle=color;ctx.lineWidth=.6+.8*p;ctx.globalAlpha=Math.max(.25,p*.65);
    if(marking.type==='dashed'){const period=LANE_DASH+LANE_GAP;ctx.setLineDash([LANE_DASH*scale,LANE_GAP*scale]);ctx.lineDashOffset=(((l[0]?.[0]||0)+laneDashPhase(f))%period)*scale}
    ctx.stroke();ctx.setLineDash([]);ctx.lineDashOffset=0;ctx.globalAlpha=1;
   });
  }
  if(checked('edges'))f.edges.forEach((l,i)=>line(l,tone('#ff5c5c'),f.es[i]>1,.6*edgeConfidence(f.es[i]),1));

  if(checked('leads')){
   f.leads.forEach((l,i)=>{if(l.x<0||l.x>range)return;ctx.globalAlpha=l.p<.5?.45:1;vehicle(X(l.y),Y(l.x),tone('#81b5ff'));annotate(`모델 ${i+1} · ${targetValue(l,-l.y)}`,X(l.y),Y(l.x),tone('#c5daff'),i===0?1:-1);ctx.globalAlpha=1});
   const l=f.selected;if(l&&l.x>=0&&l.x<=range){const x=X(l.y),y=Y(l.x);vehicle(x,y,tone('#eee7bc'),12,19,true);annotate(`선택 · ${targetValue(l,-l.y)}`,x,y,tone('#eee7bc'),1,2)}
  }
  for(const target of f.radarTargets||[]){
   const style=targetStyle[target.group];if(!style||!checked(style.toggle)||target.x< -rear||target.x>range)continue;
   const x=X(target.y),y=Y(target.x);vehicle(x,y,tone(style.color));
   annotate(`${style.label} ${target.index+1} · ${targetValue(target,target.yRel)}`,x,y,tone(style.color),target.group==='left'?-1:1);
  }
 }
 if(checked('ccncTargets')&&frameAvailable(f))for(const target of f.ccncTargets||[]){
  if(target.x<0||target.x>range)continue;
  const x=X(target.y),y=Y(target.x),color=ccncTargetColor(target);
  vehicle(x,y,tone(color),12,20);
  if(checked('boxLabels')){
   const text=`${target.slot} · ${targetValue(target,target.yRel)}`;
   if(checked('boxLabelsBelow'))hudLabel(ctx,text,x,y+24,color,4,w||ctx.canvas.width,false);
   else annotate(text,x,y,tone(color),target.slot==='LF'?-1:1,target.slot==='FF'?1:0);
  }
 }
 if(rear&&valid)for(const target of f.ccncRearTargets||[]){
  if(target.x< -rear||target.x>0)continue;
  const x=X(target.y),y=Y(target.x),color=tone('#4aaaff');vehicle(x,y,color,12,20);
  if(checked('boxLabels'))annotate(`${target.slot} · ${targetValue(target,target.yRel)}`,x,y,color,target.slot==='LR'?-1:1);
 }
 setTextIfChanged($('rearStatus'),rear&&f.ccncRearTargets===undefined?'기존 변환 데이터에 후방 정보가 없습니다. 로그를 다시 변환하면 기록된 LR·RR을 확인할 수 있습니다.':'');
 setTextIfChanged($('ccncStatus'),checked('ccncTargets')&&(!frameAvailable(f)||f.ccncTargets==null)?'이 시점의 CCNC 송신 데이터가 없습니다.':'');
 if(checked('liveTracks'))for(const target of rawTargets){
  if(target.x< -rear||target.x>range)continue;
  const x=X(target.y),y=Y(target.x);ctx.strokeStyle=tone('#78e9fa');ctx.lineWidth=1.5;ctx.globalAlpha=target.measured?.9:.5;ctx.beginPath();
  ctx.arc(x,y,3,0,Math.PI*2);if(target.measured){ctx.fillStyle=tone('#78e9fa');ctx.fill()}
  ctx.stroke();ctx.globalAlpha=1;
  if(checked('liveTrackLabels'))annotate(targetValue(target,target.yRel),x,y,tone('#78e9fa'),target.y<0?-1:1);
 }
 ctx.restore();
 if(valid&&checked('bsdWalls'))blindspotLevels(data.frames,idx,t).forEach((amount,i)=>paintBlindspotEdge(ctx,w,h,amount,i,t));
 if(checked('ccncRoad')&&frameAvailable(f))drawBlinkers(ctx,f.roadSignals??f.ccncRoad,f.t,42,w-16,(h-48)/2);
 placeLabels();
 vehicle(cx,cy,mapInk('ego'),12,22);ctx.fillStyle=mapInk('text');ctx.textAlign='center';ctx.fillText('내 차량',cx,cy+25);ctx.textAlign='left';
 if(!valid){ctx.fillStyle=mapInk('warn');ctx.fillText(missingModelMessage(),45,45)}
 setAttrIfChanged(canvas,'aria-label',`주행 상황. 현재 radarState 중앙·좌우 차량 ${(valid?f.radarTargets||[]:[]).length}개. 전방 범위 ${range}m, 후방 범위 ${rear}m.`);
 }
 const percent=n=>Number.isFinite(n)?(n*100).toFixed(1)+'%':'—';
 const distance=$('boundaryDistance').getAttribute('aria-pressed')==='true';
 // Lengths in this panel: the figure with a small muted unit, so the longest lane y[0] (-15.555) fits beside the
 // line sample and every card reads alike.
 const length=(el,value,digits,signed)=>{
  if(!Number.isFinite(value)){setTextIfChanged(el,'—');return}
  const text=(signed&&value>0?'+':'')+value.toFixed(digits);
  if(el.lastElementChild?.classList.contains('unit')){
   if(el.firstChild.nodeValue!==text)el.firstChild.nodeValue=text;
   return;
  }
  const unit=document.createElement('small');unit.className='unit';unit.textContent='m';el.replaceChildren(text,unit);
 };
 ['lane0','left','right','lane3'].forEach((id,i)=>{if(valid&&distance)length($(id),f.laneY0?.[i],3,true);else setTextIfChanged($(id),valid?percent(f.lp[i]):'—')});
 // Cluster lane line type inside the own-lane cards: a short piece of the line (colour, solid/dashed) on the inner
 // edge of 차선 1 and 차선 2, so the two face each other like the lane. Hidden and undocumented codes draw nothing.
 [['laneLineLeft',1],['laneLineRight',2]].forEach(([id,i])=>{const code=valid?laneLineCode(f,i):undefined,style=LANE_LINE_CODES[code],el=$(id);setHiddenIfChanged(el,!style||style.type==='hidden');if(el.hidden||el.dataset.code===String(code))return;
  el.dataset.code=code;el.dataset.type=style.type;el.style.setProperty('--lane',style.color);el.title=`${i===1?'왼쪽':'오른쪽'} 차선 · ${style.label} (${i===1?'LANELINE_LEFT':'LANELINE_RIGHT'} ${code})`;el.setAttribute('aria-label',`${i===1?'왼쪽':'오른쪽'} 차선 ${style.label}`)});
 ['edge0','edge1'].forEach((id,i)=>{if(valid)length($(id),distance?f.edgeY0?.[i]:f.es[i],3,distance);else setTextIfChanged($(id),'—')});
 renderRadarValues(f,valid,rawTargets,rawVisible);
 renderSteering(f);
 setTextIfChanged($('egoSpeed'),frameAvailable(f)&&Number.isFinite(f.egoSpeedKph)?f.egoSpeedKph.toFixed(1):'—');
 renderRoadLimitHud(f,frameAvailable(f));
 renderDriveHud(f,frameAvailable(f));
 renderFcwHud(f,frameAvailable(f));
 if(valid&&f.selected)length($('lead'),f.selected.x,1,false);else setTextIfChanged($('lead'),'앞차 미감지');
 setAttrIfChanged($('lead'),'title',f.selected?(f.selected.radar?'레이더 사용':'비전 기반'):'');
 setTextIfChanged($('frame'),frameAvailable(f)?'FRAME '+f.id:'FRAME —');
}
// Folded details keep their rows untouched. Open tables retain row/cell identity across model frames.
function updateValueRows(body,values,empty,columns,colors=[]){
 if(!values.length)values=[[empty]];
 while(body.rows.length>values.length)body.deleteRow(-1);
 values.forEach((values,i)=>{
  const row=body.rows[i]||body.insertRow();
  while(row.cells.length>values.length)row.deleteCell(-1);
  values.forEach((value,j)=>{
   const cell=row.cells[j]||row.insertCell(),text=String(value);
   const span=values.length===1?columns:1;if(cell.colSpan!==span)cell.colSpan=span;
   if(cell.textContent!==text)cell.textContent=text;
   if(j===0){const color=colors[i]||'';if(cell.dataset.color!==color){cell.style.color=color;cell.dataset.color=color}}
  });
 });
}
function renderRadarValues(f,valid,rawTargets,rawVisible){
 const radar=$('radarRows'),raw=$('rawRows');
 const count=`· ${rawTargets.length}개`;if($('rawCount').textContent!==count)$('rawCount').textContent=count;
 if(!roadShown())return;  // drawn again when the 주행 상황 tab or the panel comes back
 if(radar.closest('details').open){
  const targets=valid?(f.radarTargets||[]):[];
  updateValueRows(radar,targets.map(target=>[targetStyle[target.group].label+' '+(target.index+1),target.x.toFixed(2),target.yRel.toFixed(2),target.vRel.toFixed(2),target.radar?'예':'아니오',target.trackId]),'이 시점에 유효한 중앙·좌우 차량이 없습니다.',6,targets.map(target=>tone(targetStyle[target.group].color)));
 }
 if(raw.closest('details').open){
  $('rawTiming').textContent=rawVisible?`메시지 시각 차이 ${f.liveTracksDeltaMs.toFixed(1)}ms`:'이 시점의 유효한 liveTracks 메시지가 없습니다.';
  updateValueRows(raw,rawTargets.map(target=>[target.trackId,target.x.toFixed(2),target.yRel.toFixed(2),target.vRel.toFixed(2),target.measured?'예':'아니오',target.source,target.trackState]),'표시할 liveTracks 감지점이 없습니다.',7);
 }
}
for(const id of ['radarRows','rawRows'])$(id).closest('details').addEventListener('toggle',event=>{if(event.currentTarget.open)render()});
if(observeRoad)new ResizeObserver(()=>{roadWidth=roadHeight=0;render()}).observe(canvas);
loadData().catch(e=>playbackError(e.message));requestAnimationFrame(tick);

// The sticky video (phones) starts right below the app bar, whatever its wrapped height.
const appBar=document.querySelector('.app-bar');
function sizeAppBar(){document.body.style.setProperty('--app-bar-height',`${Math.ceil(appBar.getBoundingClientRect().height)}px`)}
const cameraPanel=document.querySelector('.camera-panel');
// Scrolling a control into view (focus, find, links) keeps it clear of the sticky app bar and, on phones, the video.
function sizeCamera(){
 const height=Math.ceil(cameraPanel.getBoundingClientRect().height),sticky=getComputedStyle(cameraPanel).position==='sticky';
 document.body.style.setProperty('--camera-height',`${height}px`);
 document.documentElement.style.setProperty('--replay-scroll-top',`${Math.ceil(appBar.getBoundingClientRect().height)+(sticky?height:0)+8}px`);
}
new ResizeObserver(()=>{sizeAppBar();sizeCamera()}).observe(appBar);sizeAppBar();new ResizeObserver(sizeCamera).observe(cameraPanel);sizeCamera();
// The floating transport bar: the page keeps this much room below its content so the bar never hides the end.
const transport=document.querySelector('.playback');
// The layout height, so the quarter-turned full screen (see the full screen button) does not measure the bar's length.
// While a segment loads the bar shows only a message; it keeps the height its controls last had (remembered per kind of
// screen), so the video sized against it does not grow while loading and shrink once the controls appear.
const transportKey=()=>'roadviewer-transport-h-'+(matchMedia('(pointer:coarse)').matches?'touch':'mouse')+(innerWidth<720?'-narrow':'');
function sizeTransport(){
 if(!document.fullscreenElement&&!document.body.classList.contains('transport-mini')){
  if(!$('playbackControls').hidden){if(transport.style.minHeight)transport.style.minHeight='';else try{localStorage.setItem(transportKey(),String(transport.offsetHeight))}catch{}}
  else{let h=0;try{h=Number(localStorage.getItem(transportKey()))}catch{}const min=h>0&&h<400?h+'px':'';if(transport.style.minHeight!==min)transport.style.minHeight=min}
 }
 document.documentElement.style.setProperty('--transport-height',`${transport.offsetHeight}px`);
}
new ResizeObserver(sizeTransport).observe(transport);sizeTransport();

// Set by the stacked layout below: the app bar folding moves the picture against the transport bar.
let barFoldChanged=()=>{};
// While playing, the controls over the video (title, camera/overlay, full screen) fade out and, on short or touch screens,
// the app bar folds away so the picture gets the room. A touch, mouse movement or keyboard focus on the video shows the video
// controls for a few seconds; pausing shows everything. Open menus and focused controls keep them up.
(()=>{
 const root=document.body,stage=$('videoStage'),short=matchMedia('(max-height:820px),(pointer:coarse)'),hover=matchMedia('(hover:hover)'),SHOW=3000;
 let timer=0;
 const playing=()=>$('play').dataset.playing==='true';
 const resizingMap=()=>stage.querySelector('.video-map.is-sizing');
 const busy=()=>!!(appBar.querySelector('details[open]')||stage.querySelector(':focus-visible')||resizingMap()
  ||(hover.matches&&stage.querySelector('.video-map-grip:hover'))||document.querySelector('.rv-choice-dialog[open]'));
 function sync(){
  const idle=playing()&&!root.classList.contains('hud-awake');
  root.classList.toggle('hud-idle',idle)
  // The bar stays folded for the whole playback (touches only bring back the video controls), so the picture does not
  // jump on every tap; keyboard focus in the bar unfolds it.
  const folded=playing()&&short.matches&&!document.fullscreenElement&&!appBar.contains(document.activeElement);
  if(root.classList.contains('bar-folded')!==folded){root.classList.toggle('bar-folded',folded);barFoldChanged()}
 }
 function sleepLater(){clearTimeout(timer);timer=setTimeout(()=>{if(busy())return sleepLater();root.classList.remove('hud-awake');sync()},SHOW)}
 function wake(){root.classList.add('hud-awake');sleepLater();sync()}
 // A tap on the picture itself toggles them while playing (shown → hidden at once, hidden → shown); a tap on a control or
 // on the transport bar only keeps them up. One tap delivers pointerdown, touchstart and click, whichever the browser
 // supports, so only the first of them within a short window counts.
 let lastTap=0,dismissed=-1e9;
 function tap(e){
  const now=performance.now();if(now-lastTap<450)return;lastTap=now;
  const onPicture=stage.contains(e.target)&&!e.target.closest('button,select,input,label,a,summary,[role=button],.video-map,.glass,.video-tools,.video-title,.video-hud,.video-messages');
  if(onPicture&&playing()&&!root.classList.contains('hud-idle')&&!resizingMap()){clearTimeout(timer);root.classList.remove('hud-awake');dismissed=now;sync();return}
  wake();
 }
 for(const type of ['pointerdown','touchstart','click'])cameraPanel.addEventListener(type,tap,{capture:true,passive:true});
 // Mouse movement over the video shows them too, but not the jitter of the click that just hid them.
 stage.addEventListener('pointermove',e=>{if(e.pointerType==='mouse'&&performance.now()-dismissed>800)wake()});
 stage.addEventListener('focusin',wake);appBar.addEventListener('focusin',sync);appBar.addEventListener('focusout',()=>setTimeout(sync));
 new MutationObserver(()=>{if(!playing()){clearTimeout(timer);root.classList.remove('hud-awake')}sync()}).observe($('play'),{attributes:true,attributeFilter:['data-playing']});
 short.addEventListener?.('change',sync);document.addEventListener('fullscreenchange',sync);sync();
})();

// The video stays in view while the analysis scrolls: beside it (side by side) or above it (stacked). Stacked, the video
// collapses with the scroll like a collapsing header: its place in the page keeps the full height, the card sticks once the
// video has given up 40% of its height, and the picture's height (and width on wide screens) follows the scroll position
// pixel for pixel, so the page moves exactly with the finger and the video keeps whatever size the scroll stopped at.
// On short phone screens (Fold cover display) the transport bar also folds into one row (play · seek · time) while
// scrolling down; scrolling up or a tap on its free area opens it again.
(()=>{
 const root=document.body,stage=$('videoStage'),road=document.querySelector('.road-panel'),shortPhone=matchMedia('(max-width:719px) and (max-height:720px)');
 const barFolds=matchMedia('(max-height:820px),(pointer:coarse)');
 const MIN=.6;
 function set(name,on){if(root.classList.contains(name)!==on)root.classList.toggle(name,on)}
 // Side by side (analysis to the right of the video) or stacked, from the actual layout; horizontal offsets ignore sticky shifts.
 function layout(){
  const stacked=road.offsetLeft<cameraPanel.offsetLeft+cameraPanel.offsetWidth-1;
  set('layout-stacked',stacked);set('layout-side',!stacked);
 }
 let lastY=scrollY,travel=0,fullWidth=0,fullHeight=0,shrink=-1,frame=0,videoCover=0;
 // The full size follows the room the panel gives (its content width, and the screen height left by the app bar and
 // the transport bar, as in the side-by-side layout) and the picture's aspect ratio. Not the video's own width: that
 // is set from this size, so a first measure taken while the page was still hidden (opened from the list) kept the
 // video at the 320px fallback for good.
 function sizeVideo(){
  // The height the picture may take: from its top (under the app bar, or at the top when the bar is folded away) down to
  // 8px above the floating transport bar, measured from the page's own spacing rather than a fixed allowance.
  const pageTop=parseFloat(getComputedStyle(cameraPanel.closest('main')||cameraPanel).paddingTop)||0;
  const barTop=innerHeight-(parseFloat(getComputedStyle(transport).bottom)||0)-transport.offsetHeight-8;
  const roomFolded=Math.max(120,Math.round(barTop-pageTop)),roomOpen=Math.max(120,roomFolded-appBar.offsetHeight);
  root.style.setProperty('--video-room',roomOpen+'px');root.style.setProperty('--video-room-folded',roomFolded+'px');
  if(shrink<=0){
   const style=getComputedStyle(cameraPanel),room=cameraPanel.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
   // Where the app bar folds away while playing (short or touch screens), its room goes to the picture: playing, the
   // video then just clears the transport bar; paused, the bar's controls over the video move up (--video-cover).
   const tall=(barFolds.matches?roomFolded:roomOpen)*videoAspect();
   if(room>0)fullWidth=Math.max(160,Math.min(room,tall));
  }
  if(!fullWidth)return;
  fullHeight=Math.round(fullWidth/videoAspect());
  root.style.setProperty('--video-full-h',fullHeight+'px');root.style.setProperty('--shrink-range',Math.round(fullHeight*(1-MIN))+'px');
 }
 v.addEventListener('loadedmetadata',sizeVideo);
 // How far the card has scrolled under the app bar = how much height the video gives up.
 function collapse(){
  frame=0;
  // How much of the picture's bottom the transport bar covers (paused, with the app bar shown).
  {const on=root.classList.contains('compact-media'),cover=on?Math.max(0,Math.round(stage.getBoundingClientRect().bottom-transport.getBoundingClientRect().top)):0;
   if(cover!==videoCover){videoCover=cover;root.style.setProperty('--video-cover',cover+'px')}}
  if(!root.classList.contains('compact-media')||!fullHeight){if(shrink!==0){shrink=0;root.style.setProperty('--shrink-d','0px');set('media-shrunk',false)}return}
  const barBottom=Math.max(0,appBar.getBoundingClientRect().bottom),range=fullHeight*(1-MIN);
  const d=Math.round(Math.max(0,Math.min(range,barBottom-cameraPanel.getBoundingClientRect().top)));
  if(d===shrink)return;shrink=d;
  root.style.setProperty('--shrink-d',d+'px');set('media-shrunk',d>range/2);
 }
 const schedule=()=>{if(!frame)frame=requestAnimationFrame(collapse)};
 function update(){
  const on=root.classList.contains('layout-stacked')&&!document.fullscreenElement;
  // The root element carries the same flag: a :has() over the whole page on :root is looked at again on every change
  // of the page (each frame during playback).
  set('compact-media',on);document.documentElement.toggleAttribute('data-compact-media',on);schedule();
  if(!on){set('transport-mini',false);return}
  const y=scrollY,delta=y-lastY;lastY=y;
  // An open menu or dialog keeps the transport bar still, so nothing moves under the pointer.
  if(appBar.querySelector('details[open]')||document.querySelector('dialog[open]')){travel=0;return}
  travel=Math.sign(delta)===Math.sign(travel)?travel+delta:delta;
  if(y<8){set('transport-mini',false);travel=0;return}
  if(travel>24&&y>80&&shortPhone.matches)set('transport-mini',true);
  else if(travel<-32)set('transport-mini',false);
 }
 addEventListener('scroll',update,{passive:true});shortPhone.addEventListener?.('change',update);document.addEventListener('fullscreenchange',update);
 new ResizeObserver(()=>{layout();update()}).observe(document.getElementById('replayViews'));
 const resized=()=>{if(shrink<=0)sizeVideo();schedule()};
 new ResizeObserver(resized).observe(cameraPanel);new ResizeObserver(resized).observe(transport);addEventListener('resize',resized);barFolds.addEventListener?.('change',resized);
 new ResizeObserver(resized).observe(appBar);
 // The app bar folding (playing) or unfolding moves the picture against the transport bar.
barFoldChanged=schedule;appBar.addEventListener('transitionend',schedule);transport.addEventListener('animationend',schedule);
 transport.addEventListener('pointerdown',e=>{if(root.classList.contains('transport-mini')&&!e.target.closest('button,input,select,label,a,.seekbar')){root.classList.remove('transport-mini');travel=0}});
 layout();sizeVideo();update();
})();

// Touch: a tapped button must not keep focus. On Android a focused control left behind by a tap can stop the next fling
// dead instead of letting it coast, so focus is dropped when the next touch starts (outside open dialogs and text fields).
// Keyboard and screen-reader focus are untouched: they do not start with a touch on the page.
document.addEventListener('touchstart',()=>{
 const el=document.activeElement;
 if(!el||el===document.body||document.querySelector('dialog[open]'))return;
 if(el.matches('button,summary,a,[role=tab],[role=option],[role=menuitem]')&&!el.closest('details[open]>:not(summary)'))el.blur();
},{capture:true,passive:true});

// Layout changes leave the video element and playback state intact.
const splitView=$('splitView'),stackView=$('stackView'),layoutPreferenceKey='roadviewer-replay-layout';
function setReplayLayout(mode){
 document.body.classList.toggle('split-view',mode==='split');
 document.body.classList.toggle('stack-view',mode==='stack');
 splitView.setAttribute('aria-pressed',String(mode==='split'));
 stackView.setAttribute('aria-pressed',String(mode==='stack'));
}
try{
 const saved=localStorage.getItem(layoutPreferenceKey);
 const mode=saved===null?(localStorage.getItem('roadviewer-replay-split-view')==='true'?'split':'auto'):saved;
 setReplayLayout(['split','stack'].includes(mode)?mode:'auto');
}catch{setReplayLayout('auto')}
function toggleReplayLayout(button,mode){
 const next=button.getAttribute('aria-pressed')==='true'?'auto':mode;
 setReplayLayout(next);
 try{localStorage.setItem(layoutPreferenceKey,next)}catch{}
}
splitView.onclick=()=>toggleReplayLayout(splitView,'split');
stackView.onclick=()=>toggleReplayLayout(stackView,'stack');

$('boundaryDistance').onclick=()=>{
 const enabled=$('boundaryDistance').getAttribute('aria-pressed')!=='true';
 $('boundaryDistance').setAttribute('aria-pressed',String(enabled));
 $('boundaryMode').textContent=enabled?'첫 점 y[0] · 왼쪽 − / 오른쪽 + · m':'차선 확률 · 로드엣지 표준편차';
 $('edge0Label').textContent=enabled?'왼쪽 로드엣지 y[0]':'왼쪽 로드엣지';
 $('edge1Label').textContent=enabled?'오른쪽 로드엣지 y[0]':'오른쪽 로드엣지';
 render();
};

function logSegmentInfo(name){
 const match=/^(.+?)\s*\/\s*구간\s*(\d+)$/.exec(name||'')||/^(.{20})--(\d+)$/.exec(name||'');
 if(!match)return null;
 const number=Number(match[2]);
 return Number.isSafeInteger(number)?{route:match[1],number}:null;
}
const SEGMENT_STATES={unconverted:'미변환',queued:'대기 중',processing:'준비 중',error:'변환 실패'};
// 보기 메뉴 › 재생 (kept on this browser): 끝나면 다음 구간 재생 (off by default) opens the drive's next playable segment
// when this one plays to its end; 구간을 옮기면 일시정지 (on by default) is what moving to another segment always did,
// and off, a move made while playing goes on playing there. The next page starts playing when it is ready
// (rv-resume-play names it; the video is muted, so no gesture is needed).
const AUTO_NEXT_KEY='roadviewer-auto-next',PAUSE_ON_JUMP_KEY='roadviewer-pause-on-jump',RESUME_KEY='rv-resume-play';
let autoNext=false,pauseOnJump=true,nextDriveSegment=null;
try{autoNext=localStorage.getItem(AUTO_NEXT_KEY)==='1';pauseOnJump=localStorage.getItem(PAUSE_ON_JUMP_KEY)!=='0'}catch{}
{const show=()=>{$('autoNext').setAttribute('aria-pressed',String(autoNext));$('pauseOnJump').setAttribute('aria-pressed',String(pauseOnJump))};show();
 $('autoNext').onclick=()=>{autoNext=!autoNext;try{localStorage.setItem(AUTO_NEXT_KEY,autoNext?'1':'0')}catch{}show()};
 $('pauseOnJump').onclick=()=>{pauseOnJump=!pauseOnJump;try{localStorage.setItem(PAUSE_ON_JUMP_KEY,pauseOnJump?'1':'0')}catch{}show()}}
function goToLog(log,resume=playing&&!pauseOnJump){
 try{if(resume)sessionStorage.setItem(RESUME_KEY,log.id);else sessionStorage.removeItem(RESUME_KEY)}catch{}
 const drive=logSegmentInfo(replayLog?.name)?.route;
 // The replay map passes only an ID, taken from the current drive's track.
 const replace=!('name' in log)||(drive&&logSegmentInfo(log.name)?.route===drive);
 location[replace?'replace':'assign']('../'+encodeURIComponent(log.id)+'/');
}
// Played to the end (not sought there): on to the next segment when 끝나면 다음 구간 재생 is on.
function playedToEnd(){if(autoNext&&nextDriveSegment)goToLog(nextDriveSegment,true)}
// App bar title: when the route starts (its first segment's time, as in the log list), which segment this is and of how many.
function renderTitle(active,segments){
 const info=logSegmentInfo(active?.name),first=segments[0]?.log||active;
 // The recording's own start time when known; otherwise only the upload time, and it says so.
 const started=Number.isFinite(first?.started_at),seconds=started?first.started_at:first?.uploaded,when=Number.isFinite(seconds)?new Date(seconds*1000):null;
 const clock=when?.toLocaleTimeString('ko-KR',{hour:'numeric',minute:'2-digit'});
 const start=when?(started?clock+' 출발':'업로드 '+clock):info?'주행 '+info.route.split('--')[0].replace(/^0+(?=.)/,''):'로그 재생';
 $('titleText').title=when?(started?'출발 ':'업로드 ')+when.toLocaleString():'';
 const index=segments.findIndex(item=>item.log.id===active?.id);
 // The start time is its own span, so narrow videos can show just 구간 k (the text content stays the same).
 {const lead=document.createElement('span');if(info)lead.className='title-start';lead.textContent=info?`${start} · `:start;$('titleText').replaceChildren(lead,...(info?[`구간 ${info.number}`]:[]));}
 $('titleCount').textContent=segments.length>1&&index>=0?` (${index+1}/${segments.length})`:'';
 $('titleDate').textContent=when?when.toLocaleDateString('ko-KR',{month:'long',day:'numeric',weekday:'short'}):'';
}
// Every segment of the route under the seek bar; another ready one is one click away (same as the segment chooser).
function renderSegmentStrip(segments,current,active){
 segmentPeekItems.clear();
 const items=segments.length?segments:active?[{log:active,info:logSegmentInfo(active.name)}]:[];
 $('segmentStrip').replaceChildren(...items.map(({log,info})=>{
  const button=document.createElement('button'),here=log.id===current,state=SEGMENT_STATES[log.status];
  button.type='button';button.className='segment-block';button.dataset.status=log.status||'';button.dataset.id=log.id;segmentPeekItems.set(log.id,{log,info});
  const label=(info?'구간 '+info.number:'이 구간')+(state?' · '+state:'')+(here?' · 재생 중':'');
  button.title=label;button.setAttribute('aria-label',label);
  if(here)button.setAttribute('aria-current','true');
  button.disabled=!here&&log.status!=='ready';
  if(!here)button.onclick=()=>goToLog(log);
  return button;
 }));
 fitSegmentStrip(current!==segmentStripCurrent);segmentStripCurrent=current;
 // A rebuild (the list is polled) keeps a shown preview on its segment's new block.
 if(segmentPeekShown)showSegmentPeek($('segmentStrip').querySelector(`[data-id="${CSS.escape(segmentPeekShown)}"]`));
}
// Segment preview: a mouse over a block shows that segment's thumbnail (the log list's picture) above the strip;
// leaving hides it. Pictures are kept for the page, so each is fetched once. A finger works differently (segmentGesture).
const segmentPeekItems=new Map(),segmentPeekPictures=new Map();let segmentPeekShown=null;
const segmentThumbUrl=log=>log.status==='ready'&&(log.thumbnail||log.thumbnail_available)?`../../api/logs/${encodeURIComponent(log.id)}/thumbnail?v=${log.conversion_revision??0}${log.thumbnail_version?'&t='+log.thumbnail_version:''}${log.thumbnail?'':'&pending=1'}`:null;
function segmentPeekPicture(url){
 let img=segmentPeekPictures.get(url);
 if(!img){img=new Image();img.alt='';img.decoding='async';img.onerror=()=>img.remove();img.src=url;segmentPeekPictures.set(url,img)}
 return img;
}
function showSegmentPeek(button){
 const item=button&&segmentPeekItems.get(button.dataset.id);
 if(!item){hideSegmentPeek();return}
 const peek=$('segmentPeek'),{log,info}=item,url=segmentThumbUrl(log),pic=peek.querySelector('.segment-peek-pic');
 pic.querySelector('img')?.remove();if(url)pic.append(segmentPeekPicture(url));
 const seconds=log.started_at,state=SEGMENT_STATES[log.status];
 peek.querySelector('b').textContent=info?'구간 '+info.number:'이 구간';
 peek.querySelector('span').textContent=state||(Number.isFinite(seconds)?new Date(seconds*1000).toLocaleTimeString('ko-KR',{hour:'numeric',minute:'2-digit'}):'');
 const box=button.getBoundingClientRect(),bar=peek.parentElement.getBoundingClientRect(),half=peek.offsetWidth/2,x=box.left+box.width/2-bar.left;
 const left=Math.max(half+4,Math.min(bar.width-half-4,x));
 peek.style.left=left+'px';peek.style.bottom=bar.bottom-box.top+10+'px';peek.style.setProperty('--tail',x-left+'px');
 peek.classList.add('is-shown');segmentPeekShown=log.id;
}
function hideSegmentPeek(){$('segmentPeek').classList.remove('is-shown');segmentPeekShown=null}
// Touch: a block held 0.4 s rises out of the strip. The screen behind the controls blurs, the segment's card shows
// above its block and a looping hint (an arrow pushing 밀어서 구간이동 up) invites pushing it; sliding along the strip
// changes the segment. Pushed up off the strip, the segment is locked and only the card follows the finger: the rest
// darkens, the hint fades and the title (구간 n · 밀어서 구간이동) rises above it; the card grows as it rises, to GROW at the
// top of its travel (just under the title); past ARM px 밀어서 turns to 놓으면 and
// letting go opens it. Coming back down undoes each step; let go short of it and the card settles back and closes. On the
// segment already playing the arrow flattens and the hint stops; one that is not ready says so.
const segmentGesture=(()=>{
 const ARM=56,GROW=1.3,strip=$('segmentStrip'),panel=document.querySelector('.camera-panel'),bar=panel.querySelector('.playback');
 const under=document.createElement('div'),over=document.createElement('div');
 under.className='segment-gesture-under';over.className='segment-gesture-over';under.setAttribute('aria-hidden','true');over.setAttribute('aria-hidden','true');
 under.innerHTML='<div class="sg-blur"></div>';
 over.innerHTML='<div class="sg-dark"></div><div class="sg-title"><div class="sg-num"></div><div class="sg-sub"><span class="sg-swap"><span class="sg-push">밀어서</span><span class="sg-drop">놓으면</span></span><span>구간이동</span></div></div>'+
  '<div class="sg-hint"><div class="sg-words">밀어서 구간이동</div><div class="sg-arrow"><div class="sg-bars"><i class="sg-bar l"></i><i class="sg-bar r"></i></div></div><div class="sg-note"></div></div>'+
  '<div class="sg-card" id="segmentGestureCard"><div class="segment-peek-pic"></div><div class="segment-peek-label"><b></b><span></span></div></div>';
 bar.before(under);bar.after(over);
 const q=s=>over.querySelector(s),card=q('.sg-card'),hint=q('.sg-hint'),title=q('.sg-title');
 let st=null,flat=false,closing=0,frame=0;
 const blockOf=id=>strip.querySelector(`[data-id="${CSS.escape(id)}"]`);
 const opens=b=>!!(b&&!b.disabled&&b.onclick);
 function fill(b){
  const item=segmentPeekItems.get(b.dataset.id);if(!item)return;
  const {log,info}=item,url=segmentThumbUrl(log),pic=card.querySelector('.segment-peek-pic'),seconds=log.started_at;
  pic.querySelector('img')?.remove();if(url)pic.append(segmentPeekPicture(url));
  const name=info?'구간 '+info.number:'이 구간';
  card.querySelector('b').textContent=name;q('.sg-num').textContent=name;
  card.querySelector('span').textContent=SEGMENT_STATES[log.status]||(Number.isFinite(seconds)?new Date(seconds*1000).toLocaleTimeString('ko-KR',{hour:'numeric',minute:'2-digit'}):'');
 }
 // stop the hint where it is: the arrow eases down from its height while flattening, the words fade from where they are;
 // leaving the playing segment folds it back and restarts the loop
 function setFlat(on){
  if(on===flat)return;flat=on;
  const arrow=q('.sg-arrow'),words=q('.sg-words');
  if(on){
   const ay=getComputedStyle(arrow).translate,wy=getComputedStyle(words).translate,wo=getComputedStyle(words).opacity;
   arrow.style.animation=words.style.animation='none';arrow.style.translate=ay;words.style.translate=wy;words.style.opacity=wo;
   void arrow.offsetWidth;
   arrow.style.transition='translate .45s cubic-bezier(.42,0,.58,1),filter .45s cubic-bezier(.42,0,.58,1)';arrow.style.translate='0px 0px';words.style.opacity='0';
   hint.classList.add('is-flat');
  }else{
   hint.classList.remove('is-flat');
   for(const el of [arrow,words])el.style.animation=el.style.translate=el.style.opacity=el.style.transition='';
  }
 }
 function place(){
  const b=blockOf(st.id);if(!b){close();return}
  const open=opens(b),here=b.hasAttribute('aria-current'),notReady=!open&&!here;
  const lift=open?st.lift:0,p=Math.min(1,lift/ARM),armed=open&&p>=1,lifting=open&&lift>8;
  strip.querySelectorAll('.segment-block.is-target').forEach(x=>x!==b&&x.classList.remove('is-target'));b.classList.toggle('is-target',open);
  q('.sg-dark').style.opacity=open?(.62*p).toFixed(3):'0';
  // sizes are measured once per gesture (start, resize); per frame only the strip and block positions are read
  const sr=strip.getBoundingClientRect(),br=b.getBoundingClientRect(),{w,h,ceiling,hintH}=st.size,vw=document.documentElement.clientWidth;
  // grows from its bottom edge, so the room it needs to reach GROW is kept below the ceiling
  const rest=sr.top-12-h,room=Math.max(0,rest-ceiling),grow=Math.min(GROW,1+Math.max(0,room-ARM)/h),travel=Math.max(0,room-h*(grow-1));
  const rise=Math.min(lift,travel),scale=travel?1+(grow-1)*rise/travel:1,spread=w*(scale-1)/2;
  const left=Math.max(8+spread,Math.min(vw-w-8-spread,br.left+br.width/2-w/2)),top=rest-rise;
  st.left=left;st.top=top;st.scale=scale;card.style.transform=`translate3d(${left}px,${top}px,0) scale(${scale})`;card.classList.toggle('is-armed',armed);
  card.style.setProperty('--tx',Math.max(14,Math.min(w-14,br.left+br.width/2-left))+'px');card.classList.toggle('is-lifted',top<rest-6);
  hint.style.top=(rest-8-hintH)+'px';
  setFlat(here);hint.classList.toggle('is-note',notReady);q('.sg-note').textContent=notReady?'준비 중인 구간':'';
  hint.classList.toggle('is-gone',lifting);
  title.classList.toggle('is-shown',lifting);q('.sg-sub').classList.toggle('is-armed',armed);
  st.armed=armed;
 }
 function start(b){
  clearTimeout(closing);card.classList.remove('is-settle','is-fly');
  st={id:b.dataset.id,lift:0,locked:false,armed:false};fill(b);
  under.classList.add('is-on');over.classList.add('is-on','is-drag');card.classList.add('is-shown');measure();place();
 }
 // a finger at (x, y): the segment follows x until the finger leaves the strip upward; back on the strip it follows again
 function move(x,y){
  if(!st)return;
  const sr=strip.getBoundingClientRect(),lift=Math.max(0,sr.top-y);
  if(lift>8)st.locked=true;else if(lift===0)st.locked=false;
  if(!st.locked){
   let best=null,gap=Infinity;
   for(const b of strip.querySelectorAll('.segment-block')){const r=b.getBoundingClientRect(),d=x<r.left?r.left-x:x>r.right?x-r.right:0;if(d<gap){gap=d;best=b}}
   if(best&&best.dataset.id!==st.id){st.id=best.dataset.id;fill(best)}
  }
  st.lift=lift;
  // one layout pass per frame however many touch events arrive
  if(!frame)frame=requestAnimationFrame(()=>{frame=0;if(st)place()});
 }
 // The title sits a quarter of the way from the top down to the resting card (clear of the app bar), the card stops
 // 16 px under it.
 function measure(){
  const h=card.offsetHeight,rest=strip.getBoundingClientRect().top-12-h,barBottom=document.fullscreenElement?0:Math.max(0,document.querySelector('.app-bar')?.getBoundingClientRect().bottom||0);
  title.style.top=Math.round(Math.max(barBottom+20,rest*.25))+'px';
  st.size={w:card.offsetWidth,h,ceiling:title.offsetTop+title.offsetHeight+16,hintH:hint.offsetHeight};
 }
 function close(){
  st=null;setFlat(false);
  under.classList.remove('is-on');over.classList.remove('is-on','is-drag');card.classList.remove('is-shown','is-armed','is-lifted');
  title.classList.remove('is-shown');q('.sg-sub').classList.remove('is-armed');q('.sg-dark').style.opacity='0';hint.classList.remove('is-gone','is-note');
  strip.querySelectorAll('.segment-block.is-target').forEach(x=>x.classList.remove('is-target'));
 }
 // let go: past the line it opens the segment shown; short of it the card settles back to its block and closes
 function end(letGo){
  if(!st)return;
  const b=blockOf(st.id);
  cancelAnimationFrame(frame);frame=0;over.classList.remove('is-drag');
  if(letGo&&st.armed&&opens(b)){card.classList.add('is-fly');card.style.transform=`translate3d(${st.left}px,${st.top-30}px,0) scale(${st.scale})`;const go=b.onclick;close();card.classList.add('is-shown','is-fly');closing=setTimeout(()=>card.classList.remove('is-shown','is-fly'),460);go();return}
  card.classList.add('is-settle');st.lift=0;st.locked=false;place();
  closing=setTimeout(()=>{close();setTimeout(()=>card.classList.remove('is-settle'),500)},380);
 }
 addEventListener('resize',()=>{if(st){measure();place()}});
 return {start,move,end,locked:()=>!!st?.locked,active:()=>!!st};
})();
{
 const strip=$('segmentStrip'),HOLD=400;let hold=null,held=false,scrubX=0,scrubY=0,edgeFrame=0;
 const block=e=>e.target.closest?.('.segment-block');
 strip.addEventListener('pointerover',e=>{if(e.pointerType==='mouse'&&block(e))showSegmentPeek(block(e))});
 strip.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse')hideSegmentPeek()});
 // Touch: hold still on a block to start the gesture; moving first is a scroll. The click after a hold is swallowed.
 strip.addEventListener('pointerdown',e=>{
  if(e.pointerType==='mouse'||!block(e))return;
  const target=block(e);held=false;clearTimeout(hold?.timer);
  hold={x:e.clientX,y:e.clientY,timer:setTimeout(()=>{held=true;scrubX=hold.x;scrubY=hold.y;strip.classList.add('is-dragging');hideSegmentPeek();segmentGesture.start(target);edgeScroll()},HOLD)};
 });
 // Held on a long drive's scrolling strip, resting near either end moves the strip on so every segment can be reached.
 function edgeScroll(){
  edgeFrame=0;if(!held||!hold)return;
  if(strip.classList.contains('is-scrolling')&&!segmentGesture.locked()){
   const r=strip.getBoundingClientRect(),edge=32,before=strip.scrollLeft;
   if(scrubX<r.left+edge)strip.scrollLeft-=Math.ceil((r.left+edge-scrubX)/4);else if(scrubX>r.right-edge)strip.scrollLeft+=Math.ceil((scrubX-r.right+edge)/4);
   if(strip.scrollLeft!==before){segmentStripScrolled=true;segmentGesture.move(scrubX,scrubY)}
  }
  edgeFrame=requestAnimationFrame(edgeScroll);
 }
 strip.addEventListener('touchmove',e=>{if(!held||!hold)return;e.preventDefault();scrubX=e.touches[0].clientX;scrubY=e.touches[0].clientY;segmentGesture.move(scrubX,scrubY)},{passive:false});
 strip.addEventListener('pointermove',e=>{if(hold&&!held&&Math.hypot(e.clientX-hold.x,e.clientY-hold.y)>8){clearTimeout(hold.timer);hold=null}});
 const release=letGo=>{if(!hold)return;clearTimeout(hold.timer);hold=null;cancelAnimationFrame(edgeFrame);edgeFrame=0;if(!held)return;strip.classList.remove('is-dragging');segmentGesture.end(letGo)};
 strip.addEventListener('pointerup',()=>release(true));strip.addEventListener('pointercancel',()=>{release(false);held=false});
 strip.addEventListener('contextmenu',e=>e.preventDefault());
 strip.addEventListener('click',e=>{if(held){e.preventDefault();e.stopPropagation();held=false;return}hideSegmentPeek()},true);
 strip.addEventListener('scroll',()=>{if(!held)hideSegmentPeek()},{passive:true});
}
// Long drives: when the blocks would get narrower than is comfortable, the strip becomes a horizontally scrollable
// row of fixed-width blocks (style.css .is-scrolling) with edge fades where more exists, kept centred on the current
// segment when it changes. Manual scrolling (touch, trackpad, shift+wheel, mouse drag) is left alone until then.
let segmentStripCurrent=null,segmentStripScrolled=false;
const SEGMENT_COMFORT=16,SEGMENT_GAP=3;
// Each edge fade widens with the distance scrolled from that end (full width after 14px), instead of switching on at once;
// a slower fill left blocks looking cut off at the edge early in a scroll.
const SEGMENT_FADE=28;
function segmentStripFades(){
 const strip=$('segmentStrip'),scrolling=strip.classList.contains('is-scrolling');
 const before=scrolling?Math.max(0,strip.scrollLeft):0,after=scrolling?Math.max(0,strip.scrollWidth-strip.clientWidth-strip.scrollLeft):0;
 strip.classList.toggle('fade-left',before>1);strip.classList.toggle('fade-right',after>1);
 strip.style.setProperty('--fade-left',Math.min(SEGMENT_FADE,before*2).toFixed(1)+'px');strip.style.setProperty('--fade-right',Math.min(SEGMENT_FADE,after*2).toFixed(1)+'px');
}
function fitSegmentStrip(recentre=false){
 const strip=$('segmentStrip'),count=strip.children.length,was=strip.classList.contains('is-scrolling');
 const scrolling=count>1&&count*SEGMENT_COMFORT+(count-1)*SEGMENT_GAP>strip.clientWidth;
 strip.classList.toggle('is-scrolling',scrolling);
 if(scrolling&&(recentre||!was||!segmentStripScrolled)){
  const block=strip.querySelector('[aria-current]');
  if(block){const box=block.getBoundingClientRect(),frame=strip.getBoundingClientRect(),turned=stageTurned();
   const centre=r=>turned?r.top+r.height/2:r.left+r.width/2;
   strip.scrollTo({left:strip.scrollLeft+centre(box)-centre(frame),behavior:recentre&&was&&motionAllowed()?'smooth':'instant'})}
  segmentStripScrolled=false;
 }
 segmentStripFades();
}
{
 const strip=$('segmentStrip');let drag=null,dragged=false;
 strip.addEventListener('scroll',()=>{segmentStripFades()},{passive:true});
 // A user gesture marks the position as theirs; the next segment change re-centres.
 for(const type of ['wheel','touchstart','keydown'])strip.addEventListener(type,()=>{segmentStripScrolled=true},{passive:true});
 // Mouse drag scrolls; a drag never counts as a click on a block.
 // Pressing the mouse on the strip never starts a text selection (a drag otherwise selected the page text the pointer
 // crossed); the pressed block still takes focus, as a click would give it.
 strip.addEventListener('mousedown',e=>{if(e.button!==0)return;e.preventDefault();e.target.closest('button,a,[tabindex]')?.focus({preventScroll:true})});
 strip.addEventListener('pointerdown',e=>{if(e.pointerType==='mouse'&&e.button===0&&strip.classList.contains('is-scrolling')){drag={x:e.clientX,left:strip.scrollLeft};dragged=false}});
 addEventListener('pointermove',e=>{if(!drag)return;const dx=e.clientX-drag.x;if(Math.abs(dx)>4&&!dragged){dragged=true;segmentStripScrolled=true;strip.classList.add('is-dragging')}if(dragged)strip.scrollLeft=drag.left-dx});
 addEventListener('pointerup',()=>{drag=null;strip.classList.remove('is-dragging')});
 strip.addEventListener('click',e=>{if(dragged){e.preventDefault();e.stopPropagation();dragged=false}},true);
 new ResizeObserver(()=>fitSegmentStrip()).observe(strip);
}
function populateSegments(logs,current){
 const select=$('logSegment');select.replaceChildren();select.hidden=true;select.onchange=null;
 const active=logs.find(log=>log.id===current),info=logSegmentInfo(active?.name);
 const segments=info?logs.map(log=>({log,info:logSegmentInfo(log.name)})).filter(item=>item.info?.route===info.route).sort((a,b)=>a.info.number-b.info.number||a.log.id.localeCompare(b.log.id)):[];
 renderTitle(active,segments);renderSegmentStrip(segments,current,active);
 {const at=segments.findIndex(item=>item.log.id===current);nextDriveSegment=at<0?null:segments.slice(at+1).find(item=>item.log.status==='ready')?.log||null}
 if(segments.length<2)return;
 for(const {log,info} of segments){
  const option=document.createElement('option');option.value=log.id;
  const status=SEGMENT_STATES[log.status];
  option.textContent=`구간 ${info.number}${status?' · '+status:''}`;
  option.disabled=log.status!=='ready'&&log.id!==current;
  // Long drives: the chooser shows a light header every 10 segments ("구간 0–9 · 오전 8:46").
  let parent=select;
  if(segments.length>20){
   const group=Math.floor(info.number/10);parent=select.lastElementChild;
   if(parent?.dataset.group!==String(group)){
    parent=document.createElement('optgroup');parent.dataset.group=group;parent.dataset.first=info.number;
    const when=Number.isFinite(log.started_at)?new Date(log.started_at*1000).toLocaleTimeString('ko-KR',{hour:'numeric',minute:'2-digit'}):'';
    parent.dataset.when=when;select.append(parent);
   }
   parent.label=`구간 ${parent.dataset.first}–${info.number}${parent.dataset.when?' · '+parent.dataset.when:''}`;
  }
  parent.append(option);
 }
 select.value=current;select.hidden=false;
 select.onchange=()=>{
  const target=segments.find(item=>item.log.id===select.value)?.log;
  if(target?.status==='ready'&&target.id!==current)goToLog(target);
 };
}
// The title line is one row. One tag shows as its chip (the log name gives way to it); several show as many chips as
// fit whole, the rest as "+N" (the full list), or as their number alone where not even one fits (phones). A squeezed
// chip read as "…".
let replayTagList=[],replayTagRoom='';
// What the tags' room depends on: the line and the name beside them (it is drawn after the list answers).
const replayTagSpace=()=>{const row=$('replayTags').parentElement;return row.clientWidth+'/'+$('routeName').offsetWidth+'/'+$('titleDate').offsetWidth};
function fitReplayTags(){
 const box=$('replayTags'),all=replayTagList,single=all.length===1;box.hidden=!all.length;box.classList.toggle('single',single);
 for(let shown=single?1:Math.min(12,all.length);;shown--){
  box.replaceChildren(...recordingTagBadges(all,shown).childNodes);
  if(!shown||single||[...box.querySelectorAll('.recording-tag')].every(chip=>chip.scrollWidth<=chip.clientWidth))break;
 }
 replayTagRoom=replayTagSpace();
}
{const refit=new ResizeObserver(()=>{if(replayTagSpace()!==replayTagRoom)fitReplayTags()});for(const part of [$('replayTags').parentElement,$('routeName'),$('titleDate')])refit.observe(part)}
function syncReplayPin(pinned){
 const button=$('pinLog');button.setAttribute('aria-pressed',String(pinned));
 button.title=pinned?'구간 고정 해제':'구간 고정';button.setAttribute('aria-label',button.title);
}
$('pinLog').onclick=async()=>{
 const button=$('pinLog'),current=location.pathname.split('/').filter(Boolean).at(-1);
 button.disabled=true;
 try{
  const response=await fetch('../../api/logs/'+encodeURIComponent(current)+'/pin',{method:'POST',headers:{'Content-Type':'application/json','X-RoadViewer-Request':'1'},body:JSON.stringify({pinned:button.getAttribute('aria-pressed')!=='true'})});
  if(!response.ok)throw Error('구간 고정 설정을 저장하지 못했습니다. 다시 시도해 주세요.');
  globalThis.__rvLogListCache=null;
  const result=await response.json();syncReplayPin(result.pinned);
 }catch(e){showError(e.message)}finally{button.disabled=false}
};
// The ⋯ menu: remove the converted data, downloads, camera info, screen mode, recording info and delete for good.
// Downloads open the download dialog; recordings without download options list the log and each camera video.
// On phones the 보기 choices join this menu (the app bar has no room for a 보기 button).
const phoneLayout=matchMedia('(max-width:719px)');
let replayLog=null,replayListIsSummary=false;
function replayMenuButton(text,className){const button=document.createElement('button');button.type='button';button.textContent=text;if(className)button.className=className;return button}
async function replayDelete(url,expected){
 const response=await fetch(url,{method:'DELETE',headers:{'X-RoadViewer-Request':'1'}});
 const body=await response.json().catch(()=>({}));
 if(!response.ok)throw Error(body.message||'요청을 처리하지 못했습니다. 다시 시도해 주세요.');
 globalThis.__rvLogListCache=null;
 if(expected&&body.status!==expected)throw Error('변환 데이터 제거가 완료되지 않았습니다. 로그 목록에서 상태를 확인해 주세요.');
}
function renderReplayDownloads(log){
 replayLog=log;
 const details=$('replayDownload'),menu=$('replayDownloadMenu'),view=$('viewOptions');
 details.classList.toggle('is-empty',!log);
 const nodes=[],id=log&&encodeURIComponent(log.id);
 // Both remove the replay's data. A confirmed 제거 returns to the log list; a confirmed 완전 삭제 opens the previous
 // segment of the same drive, else the next one, and the log list only when the drive has no other playable segment.
 const destructive=(text,className,message,url,expected)=>{
  const button=replayMenuButton(text,className);
  button.onclick=async()=>{
   details.open=false;if(!confirm(`${log.name}\n${message}`))return;
   button.disabled=true;
   try{await replayDelete(url,expected);const next=className==='delete'&&replaySegmentNeighbors.find(Boolean);if(next)goToLog(next,false);else location.assign('../../')}catch(e){showError(e.message);button.disabled=false}
  };
  return button;
 };
 if(log?.status==='ready'||log?.status==='queued')nodes.push(destructive('제거','','대기 중이면 변환을 취소하고, 변환된 분석·그래프와 재생용 임시 영상을 제거할까요? 원본 로그와 보관 영상은 유지되며 자동으로 다시 변환되지 않습니다.','../../api/logs/'+id+'/prepared','unconverted'));
 if(log&&(log.download_options||replayListIsSummary)){
  const download=replayMenuButton('다운로드');
  download.onclick=async()=>{
   details.open=false;
   try{
    let item=log;
    if(!item.download_options){
     const response=await fetch('../../api/logs/'+id,{cache:'no-store'});
     if(!response.ok)throw Error('다운로드 정보를 읽을 수 없습니다.');
     item=await response.json();
    }
    openRecordingDownload([item],'../../','all');
   }catch(e){showError(e.message)}
  };
  nodes.push(download);
 }
 else if(log){
  const items=recordingDownloads(log,'../../'),videos=items.filter(item=>item.video);
  nodes.push(...items.filter(item=>!item.video).map(downloadLink));
  if(videos.length>1){const heading=document.createElement('p');heading.textContent='영상 선택';nodes.push(heading)}
  nodes.push(...videos.map(downloadLink));
 }
 if(phoneLayout.matches)nodes.push(view);else if(view.parentElement!==$('viewMenuPanel'))$('viewMenuPanel').append(view);
 nodes.push($('cameraInfoButton'),$('videoDiagnosisButton'));
 if(window.RoadViewerTheme){const theme=document.createElement('div');theme.className='menu-theme';const label=document.createElement('span');label.textContent='화면 모드';theme.append(label,window.RoadViewerTheme.control());nodes.push(theme)}
 nodes.push($('details'),menu.querySelector('.menu-version'));
 if(log)nodes.push(document.createElement('hr'),destructive('완전 삭제','delete','원본 로그·영상과 변환 데이터를 완전히 삭제할까요? 이 작업은 되돌릴 수 없습니다.','../../api/logs/'+id));
 menu.replaceChildren(...nodes);
}
renderReplayDownloads(null);
// 이전/다음 sit beside the title over the video (‹ 구간 k ›) on every screen, within reach while watching (index.html).
phoneLayout.addEventListener('change',()=>{$('viewMenu').open=false;renderReplayDownloads(replayLog)});
$('replayDownloadMenu').addEventListener('click',e=>{if(e.target.closest('a,#cameraInfoButton,#videoDiagnosisButton,#layoutWidthButton'))$('replayDownload').open=false});
$('viewMenuPanel').addEventListener('click',e=>{if(e.target.closest('#layoutWidthButton'))$('viewMenu').open=false});
// App bar and layer menus: one open at a time, placed on the roomier side and scrolled within the viewport.
const replayMenus=[...document.querySelectorAll('details.replay-menu')];
function placeReplayMenu(details){
 const menu=details.querySelector('.replay-download-menu');
 if(!details.open||!menu)return;
 menu.style.left='';menu.style.top='';menu.style.bottom='';menu.style.maxHeight='';
 // Measure the button, not the menu's animated translateY position.
 const box=details.getBoundingClientRect(),gap=6,margin=12,width=document.documentElement.clientWidth;
 // Menus open toward the side with room: end-aligned when the button sits in the right half.
 let left=box.left+box.width/2>width/2?box.width-menu.offsetWidth:0;
 left=Math.max(margin-box.left,Math.min(left,width-margin-box.left-menu.offsetWidth));
 menu.style.left=left+'px';
 // Menus below the app bar must not open underneath it (or under the sticky video on phones).
 const ceiling=details.closest('.app-bar')?margin:(parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)||margin);
 // ...nor reach under the floating transport bar at the bottom.
 const floor=details.closest('.app-bar')?8:Math.max(8,innerHeight-transport.getBoundingClientRect().top+8);
 const below=Math.max(0,innerHeight-floor-box.bottom-gap),above=Math.max(0,box.top-gap-ceiling);
 const opensAbove=menu.offsetHeight>below&&above>below;
 if(opensAbove){menu.style.top='auto';menu.style.bottom='calc(100% + 6px)'}
 // It grows out of the button's side (motion.css).
 menu.style.transformOrigin=`${Math.round(box.width/2-left)}px ${opensAbove?'100%':'0'}`;
 menu.style.maxHeight=(opensAbove?above:below)+'px';
}
const placeReplayMenus=()=>replayMenus.forEach(placeReplayMenu);
for(const details of replayMenus)details.addEventListener('toggle',()=>{if(details.open)for(const other of replayMenus)if(other!==details)other.open=false;placeReplayMenu(details)});
window.addEventListener('resize',placeReplayMenus);
window.addEventListener('scroll',placeReplayMenus,{passive:true});
document.addEventListener('click',e=>{for(const details of replayMenus)if(details.open&&!details.contains(e.target))details.open=false});
document.addEventListener('keydown',e=>{const details=replayMenus.find(d=>d.open);if(e.key==='Escape'&&details&&!document.querySelector('dialog[open]')){details.open=false;details.querySelector('summary').focus()}});
// The playable segments of the same drive just before and after this one (for 완전 삭제 above).
let replaySegmentNeighbors=[];
// The list can fail for a moment (the app restarting after an update, a slow first answer, Ingress re-authenticating):
// it is asked again after 1, 2, 4… up to 30 s, and meanwhile the title is the replay data's own name (주행 N · 구간 k)
// rather than the page's placeholder.
let logNavigationRetry=0,logNavigationTimer=null;
function placeholderTitle(){if(data?.route&&$('titleText').textContent==='로그 재생')renderTitle({name:data.route},[])}
async function loadLogNavigation({reuseRecent=false}={}){
 clearTimeout(logNavigationTimer);
 const buttons=[$('previousLog'),$('nextLog')];
 const label=(button,text,title)=>{button.querySelector('.neighbor-label').textContent=text;button.setAttribute('aria-label',text);button.title=title};
 try{
  const current=location.pathname.split('/').filter(Boolean).at(-1),cached=globalThis.__rvLogListCache;
  let list=cached;
  // Reuse the snapshot during quick segment changes, within the library's normal poll interval.
  if(!reuseRecent||!cached||performance.now()-cached.checked>=3000||!cached.data.logs.some(log=>log.id===current)){
   const response=await fetch('../../api/logs?view=summary',{cache:'no-store',headers:cached?.tag?{'If-None-Match':cached.tag}:{}});
   if(response.status!==304||!cached){
    if(!response.ok)throw Error('로그 목록을 불러오지 못했습니다.');
    const data=await response.json();if(!Array.isArray(data?.logs))throw Error('로그 목록을 불러오지 못했습니다.');
    list={tag:response.headers.get('ETag'),data};
   }
   if(globalThis.__rvLogListCache===cached){list.checked=performance.now();globalThis.__rvLogListCache=list}
  }
  const {logs}=list.data;replayListIsSummary=list.data.view==='summary';
  const active=logs.find(log=>log.id===current);
  segmentStartedAt=active?.started_at;renderRecordedTime();
  window.rvMaps?.replayLog?.(active,logs);  // Reconcile eager track load / cache revision with the live list.
  recordingNameFiles=active?.files||{};
  updateTagCatalog(logs);
  const tagButton=$('editReplayTags');tagButton.disabled=!active;
  tagButton.innerHTML=RECORDING_TAG_ICON;
  replayTagList=active?.tags||[];fitReplayTags();
  tagButton.onclick=()=>editRecordingTags([active],()=>{globalThis.__rvLogListCache=null;return loadLogNavigation()});
  syncReplayPin(!!active?.pinned);$('pinLog').disabled=!active;
  renderReplayDownloads(active);
  if(data||active)renderRecordingName($('routeName'),data?.route||active.name,recordingNameFiles).id='route';
  populateSegments(logs,current);
  const index=logs.findIndex(log=>log.id===current);
  const neighbors=index<0?[]:[logs.slice(index+1).find(log=>log.status==='ready'),logs.slice(0,index).reverse().find(log=>log.status==='ready')];
  const drive=logSegmentInfo(active?.name)?.route;
  replaySegmentNeighbors=neighbors.map(log=>drive&&logSegmentInfo(log?.name)?.route===drive?log:null);
  buttons.forEach((button,i)=>{
   const log=neighbors[i];button.disabled=!log;
   const route=logSegmentInfo(active?.name)?.route,sameRoute=route&&logSegmentInfo(log?.name)?.route===route;
   const text=(i===0?'이전 ':'다음 ')+(sameRoute?'구간':'로그');
   label(button,text,log?text+' · '+log.name:'이동할 재생 가능한 로그가 없습니다.');
   button.onclick=log?()=>goToLog(log):null;
  });
  logNavigationRetry=0;
 }catch{
  buttons.forEach(button=>{button.disabled=true;button.title='로그 목록을 불러오지 못했습니다. 잠시 후 다시 시도합니다.'});
  placeholderTitle();
  logNavigationTimer=setTimeout(loadLogNavigation,Math.min(30000,1000*2**logNavigationRetry++));
 }
}
// The list can already be in memory. Let the rest of the page mount (including rvMaps) before using it.
const pageReady=Promise.resolve().then(()=>loadLogNavigation({reuseRecent:true}));

// Full screen keeps the video and its transport bar together; hidden where the browser cannot do it (iPhone).
(()=>{
 const stage=document.querySelector('.camera-panel'),button=$('fullscreenButton');
 button.hidden=!(document.fullscreenEnabled&&stage.requestFullscreen);
 // Phones and tablets show full screen in landscape. The browser is asked to lock the orientation; where it refuses
 // (the Home Assistant app's Android WebView, iPad Safari), a portrait screen shows the stage turned a quarter turn
 // clockwise instead, so the device is simply held sideways. Turning the device to landscape undoes the turn.
 const touch=matchMedia('(pointer:coarse)'),portrait=matchMedia('(orientation:portrait)');let locked=false;
 // The root class (turned dialogs) is shared by the shell's pages: this page sets it for its own full screen and clears it
 // once nothing is full screen, so a turn left behind by a page that went away in full screen (another segment opened
 // from the full-screen controls) does not stay on this one. Another page's live full screen is left alone.
 const syncTurn=()=>{const on=document.fullscreenElement===stage&&touch.matches&&!locked&&portrait.matches;stage.classList.toggle('is-turned',on);if(on||!document.fullscreenElement)document.documentElement.classList.toggle('stage-turned',on)};
 addEventListener('fullscreenchange',syncTurn);syncTurn();
 portrait.addEventListener('change',()=>{syncTurn();render()});
 button.onclick=()=>{if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});else stage.requestFullscreen().then(async()=>{
  if(!touch.matches)return;
  try{await screen.orientation.lock('landscape');locked=true}catch{locked=false}
  syncTurn();render();
 }).catch(()=>showError('전체 화면으로 전환하지 못했습니다.'))};
 stage.addEventListener('fullscreenchange',()=>{
  const on=document.fullscreenElement===stage,text=on?'전체 화면 종료':'전체 화면';
  if(!on){if(locked)try{screen.orientation.unlock()}catch{}locked=false}
  syncTurn();button.setAttribute('aria-label',text);button.title=text;button.classList.toggle('is-active',on);render();
 });
})();

// Share layer and label preferences between recordings on this browser.
const displayPreferenceKey='roadviewer-display-preferences';
const displayControls=[...document.querySelectorAll('.road-panel .layers input, .overlay-settings-body input')];
// 앞차거리 (the cluster TARGET distance on the video): 'off', 'line' or 'arc' (default), a three-way switch saved with the rest.
let leadMark='arc';const leadMarkSwitch=$('leadMark');
const showLeadMark=()=>{for(const b of leadMarkSwitch.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.mark===leadMark))};
try{
 const saved=JSON.parse(localStorage.getItem(displayPreferenceKey)||'null');
 if(saved&&typeof saved==='object'){
  // Preserve the previous combined box/BSD choice; TARGET was always visible.
  if(typeof saved.checks?.boxBsdLabels==='boolean')for(const id of ['boxLabels','bsdLabels']){
   if(typeof saved.checks[id]!=='boolean')saved.checks[id]=saved.checks.boxBsdLabels;
  }
  for(const control of displayControls){
   if(control.type==='checkbox'&&typeof saved.checks?.[control.id]==='boolean')control.checked=saved.checks[control.id];
  }
  const label=displayControls.find(control=>control.type==='radio'&&control.value===saved.labelMode);
  if(label)label.checked=true;
  if(['off','line','arc'].includes(saved.leadMark))leadMark=saved.leadMark;
 }
}catch{}
showLeadMark();
function saveDisplayPreferences(){
 const checks=Object.fromEntries(displayControls.filter(control=>control.type==='checkbox').map(control=>[control.id,control.checked]));
 const labelMode=displayControls.find(control=>control.type==='radio'&&control.checked)?.value||'trackId';
 try{localStorage.setItem(displayPreferenceKey,JSON.stringify({checks,labelMode,leadMark}))}catch{}
}
for(const control of displayControls)control.addEventListener('change',saveDisplayPreferences);
leadMarkSwitch.addEventListener('click',event=>{const b=event.target.closest('button[data-mark]');if(!b||b.dataset.mark===leadMark)return;leadMark=b.dataset.mark;showLeadMark();saveDisplayPreferences();render()});
$('modelPath').addEventListener('change',render);
function guardRangeSlider(input,onPreview,onCommit){
 let touch=null,suppressChange=false,clearTimer=0;
 const scroller=input.closest('.overlay-settings-body,.camera-info-body,dialog');
 const restore=()=>{if(touch&&input.value!==touch.startValue)input.value=touch.startValue;onPreview()};
 const cancelTouch=()=>{if(!touch||touch.cancelled)return;touch.cancelled=true;suppressChange=true;restore()};
 const onScroll=()=>{if(!touch||touch.cancelled||touch.dragged)return;if(scroller&&Math.abs(scroller.scrollTop-touch.startScroll)>1)cancelTouch()};
 const endSuppressSoon=()=>{clearTimeout(clearTimer);clearTimer=setTimeout(()=>{suppressChange=false},0)};
 const onMove=event=>{
  if(!touch||event.pointerId!==touch.id||touch.cancelled)return;
  const dx=Math.abs(event.clientX-touch.x),dy=Math.abs(event.clientY-touch.y);
  if(!touch.dragged&&(dy>=6&&dy>dx||scroller&&Math.abs(scroller.scrollTop-touch.startScroll)>1))cancelTouch();
  else if(dx>=8&&dx>dy)touch.dragged=true;
 };
 const onCancel=event=>{if(!touch||event.pointerId!==touch.id)return;cancelTouch();touch=null;endSuppressSoon()};
 const onUp=event=>{
  if(!touch||event.pointerId!==touch.id)return;
  const active=touch;touch=null;
  if(active.cancelled){if(input.value!==active.startValue)input.value=active.startValue;onPreview();endSuppressSoon();return}
  if(active.dragged||input.value!==active.startValue){onPreview();onCommit()}
 };
 if(scroller)scroller.addEventListener('scroll',onScroll,{passive:true});
 addEventListener('pointermove',onMove);addEventListener('pointercancel',onCancel);addEventListener('pointerup',onUp);
 input.addEventListener('pointerdown',event=>{
  clearTimeout(clearTimer);suppressChange=false;
  if(event.pointerType!=='touch'){touch=null;return}
  touch={id:event.pointerId,x:event.clientX,y:event.clientY,startValue:input.value,startScroll:scroller?scroller.scrollTop:0,dragged:false,cancelled:false};
 });
 input.addEventListener('keydown',()=>{clearTimeout(clearTimer);suppressChange=false;touch=null});
 input.addEventListener('input',()=>{if(touch?.cancelled){restore();return}onPreview()});
 input.addEventListener('change',()=>{
  if(touch?.cancelled||suppressChange){suppressChange=false;if(touch)restore();return}
  onPreview();onCommit();
 });
}
const pathWidthSlider=$('modelPathWidth'),pathWidthValue=$('modelPathWidthValue');
const syncPathWidth=()=>{pathWidthSlider.value=String(Math.round(modelPathWidth*100));pathWidthValue.textContent=modelPathWidth.toFixed(2)+' m'};
syncPathWidth();
guardRangeSlider(pathWidthSlider,()=>{modelPathWidth=Number(pathWidthSlider.value)/100;syncPathWidth();render()},()=>{try{localStorage.setItem('roadviewer-path-width',String(modelPathWidth))}catch{}});
render();

try{const saved=localStorage.getItem('roadviewer-lateral-range');if([...$('lateralRange').options].some(option=>option.value===saved))$('lateralRange').value=saved}catch{}
$('lateralRange').onchange=()=>{try{localStorage.setItem('roadviewer-lateral-range',$('lateralRange').value)}catch{}render()};
render();

// Screen-width profiles keep phone, tablet and desktop preferences separate.
const layoutWidth=$('layoutWidth'),layoutWidthValue=$('layoutWidthValue'),mobileLayout=matchMedia('(max-width:600px)'),tabletLayout=matchMedia('(max-width:1280px)');
function widthProfile(){
 if(mobileLayout.matches)return {key:'roadviewer-layout-width-mobile',min:50,max:100,step:1,default:100,unit:'%',label:'모바일 화면 폭'};
 if(tabletLayout.matches)return {key:'roadviewer-layout-width-tablet',min:320,max:1280,step:20,default:1280,unit:'px',label:'태블릿 화면 폭'};
 return {key:'roadviewer-layout-width',min:720,max:1920,step:20,default:1420,unit:'px',label:'최대 화면 폭'};
}
function syncLayoutWidth(){
 const profile=widthProfile();let saved;try{saved=Number(localStorage.getItem(profile.key))}catch{}
 const width=Math.max(profile.min,Math.min(profile.max,saved||profile.default));
 layoutWidth.min=String(profile.min);layoutWidth.max=String(profile.max);layoutWidth.step=String(profile.step);layoutWidth.value=String(width);
 $('layoutWidthLabel').textContent=profile.label;
 $('layoutWidthMin').textContent=profile.min+profile.unit;$('layoutWidthMax').textContent=profile.max+profile.unit;
 applyLayoutWidth(width);
}
function applyLayoutWidth(value){
 const profile=widthProfile(),width=Number(value);
 document.body.style.setProperty('--layout-width',profile.unit==='%'?'100%':width+'px');
 document.body.style.setProperty('--mobile-layout-width',profile.unit==='%'?width+'%':'100%');
 layoutWidthValue.textContent=width+(profile.unit==='%'?'%':' px');
}
syncLayoutWidth();mobileLayout.addEventListener('change',syncLayoutWidth);tabletLayout.addEventListener('change',syncLayoutWidth);
layoutWidth.oninput=()=>{applyLayoutWidth(layoutWidth.value);try{localStorage.setItem(widthProfile().key,layoutWidth.value)}catch{}};
$('resetLayoutWidth').onclick=()=>{const profile=widthProfile();layoutWidth.value=String(profile.default);applyLayoutWidth(layoutWidth.value);try{localStorage.removeItem(profile.key)}catch{}};

// A dialog opened from a menu item returns focus to the (now closed) menu's button.
function menuFocusTarget(element){return element?.closest?.('details:not([open])')?.querySelector('summary')||element}
function settingsDialog(dialog,button,closeButton,focus,onOpen){
 let oldOverflow='',returnTo=null;
 const open=()=>{if(dialog.open)return;onOpen?.();returnTo=button||document.activeElement;oldOverflow=document.body.style.overflow;document.body.style.overflow='hidden';dialog.showModal();focus().focus({preventScroll:true})};
 if(button)button.onclick=open;
 const close=()=>dialog.close();
 closeButton.onclick=close;
 dialog.addEventListener('close',()=>{document.body.style.overflow=oldOverflow;menuFocusTarget(returnTo)?.focus?.({preventScroll:true})});
 dialog.addEventListener('cancel',e=>{e.preventDefault();close()});
 dialog.addEventListener('click',e=>{if(e.target!==dialog)return;const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close()});
 return open;
}
// Freeze only the allowlisted numbers and states. Never copy a URL, error string or recording metadata.
function diagnosisText(previous,s,state){
 const number=(n,unit='')=>Number.isFinite(n)?String(+n.toFixed(3))+unit:'미측정';
 const pair=(key,unit)=>number(previous?.[key])+' → '+number(s[key],unit);
 const source=!v.src?'없음':v.src.startsWith('blob:')?'blob':'stream';
 const reason=state?.reason||(s.preparing?'영상 준비 중':v.error?'영상 오류':s.seeking?'탐색 중':!s.playing?'일시정지':s.paused||s.ready<3?'재생 대기 중':'재생 중');
 return [
  reason+' · '+(Object.hasOwn(videoLabels,videoSource)?videoSource:'없음')+' · '+source,
  '가시성 '+(s.visible?'보임':'숨김')+' · playing '+s.playing+' · paused '+s.paused+' · seeking '+s.seeking,
  'readyState '+s.ready+' · 너비 '+s.width+' · '+number(s.rate,'배속'),
  '관측 간격 '+number(previous?(s.now-previous.now)/1000:null,'초')+' · 무진행 '+number(state?state.elapsed/1000:null,'초'),
  '긴 공백 '+number(state?.gaps,'회')+' · 최대 '+number(state?.maxGap,'ms'),
  'currentTime '+pair('time','초'),
  s.callbacks===null?'프레임 콜백 미지원':'프레임 콜백 지원 '+pair('callbacks','회')+' · mediaTime '+pair('media','초'),
  s.total===null?'프레임 통계 미지원':'totalVideoFrames '+pair('total')+' · droppedVideoFrames '+pair('dropped')
 ].join('\n');
}
{
 const dialog=$('videoDiagnosis'),summary=$('diagnosisSummary'),actions=$('diagnosisActions'),status=$('diagnosisCopyStatus');
 const open=settingsDialog(dialog,null,$('diagnosisClose'),()=>$('diagnosisClose'));
 let opener;
 function diagnose(event){
  if(dialog.open)return;
  opener=event.currentTarget;
  const available=!!data?.video;
  $('diagnosisEmpty').hidden=available;$('diagnosisContent').hidden=!available;
  status.textContent='';summary.textContent='';actions.replaceChildren();
  if(available){
   summary.textContent=(recentNotice?'최근 안내 당시\n'+recentNotice+'\n\n':'')+'현재\n'+diagnosisText(watchState?.sample,playbackSample(performance.now()),watchState);
   for(const source of [videoSource,...Object.keys(videoLabels).filter(key=>key!==videoSource&&data.videos?.[key])]){
    const button=document.createElement('button');button.type='button';button.dataset.source=source;
    button.textContent=source===videoSource?'같은 화질 다시 시도':'이번 구간만 '+(source==='qcamera'?'저용량 전방':videoLabels[source]);
    button.onclick=()=>{
     if(videoDisposed||!(data.videos||{qcamera:data.video})[source])return;
     dialog.close();failedVideos.clear();showError('');selectVideo(source);
    };
    actions.append(button);
   }
  }
  dialog.hidden=false;open();dialog.scrollTop=0;
 }
 $('videoDiagnosisButton').onclick=notice.onclick=diagnose;
 dialog.addEventListener('close',()=>{
  dialog.hidden=true;
  const target=opener===notice&&notice.isConnected&&!notice.hidden?notice:document.querySelector('#replayDownload>summary');
  if(!videoDisposed)target?.focus({preventScroll:true});
 });
 $('diagnosisCopy').onclick=async()=>{
  try{await navigator.clipboard.writeText(summary.textContent);status.textContent='요약을 복사했습니다.'}
  catch{status.textContent='요약을 길게 눌러 선택하거나 요약 부분만 캡처해 주세요.'}
 };
}
settingsDialog($('layoutWidthDialog'),$('layoutWidthButton'),$('layoutWidthClose'),()=>layoutWidth);
(()=>{
 const groups={cellular:'qualityCellular',wifi:'qualityWifi'};
 const sync=()=>{
  for(const [network,name] of Object.entries(groups)){const value=preferredQuality(network);for(const input of document.getElementsByName(name))input.checked=input.value===value}
  const {network,known}=videoNetwork();
  $('keepVideoSource').checked=keepingSource();
  $('videoQualityNetwork').textContent=known?`현재 연결: ${videoQuality[network].label}`:`현재 연결을 확인할 수 없어 ${videoQuality[network].label} 설정을 따릅니다.`;
 };
 for(const [network,name] of Object.entries(groups))for(const input of document.getElementsByName(name))input.onchange=()=>{try{localStorage.setItem(videoQuality[network].key,input.value)}catch{}};
 $('keepVideoSource').onchange=()=>{const on=$('keepVideoSource').checked;try{localStorage.setItem(KEEP_SOURCE_KEY,on?'1':'0')}catch{}if(on&&videoSource)rememberSource(videoSource)};
 // The connection object outlives the page: its listener goes with the page, or it kept the whole page (and its log) alive.
 {const changed=()=>{if($('videoQualityDialog').open)sync()};navigator.connection?.addEventListener?.('change',changed);if(typeof onPageDispose==='function')onPageDispose(()=>navigator.connection?.removeEventListener?.('change',changed))}
 // Opened from the camera choice list's 기본 화질 button (choices.js).
 const open=settingsDialog($('videoQualityDialog'),null,$('videoQualityClose'),()=>document.querySelector(`input[name="${groups[videoNetwork().network]}"]:checked`),sync);
 $('videoSource').addEventListener('rv:choice-action',open);
})();

// Web fonts may finish after the first paused canvas frame.
document.fonts.ready.then(()=>{if(canvas.isConnected)render()});

// Mobile text entry must not scroll underneath the floating transport bar.
const syncTextEditing=()=>document.body.classList.toggle('text-editing',matchMedia('(pointer:coarse)').matches&&!!document.activeElement?.matches('textarea,input:not([type]),input[type=text],input[type=search],[contenteditable=true]'));
document.addEventListener('focusin',syncTextEditing);
document.addEventListener('focusout',()=>requestAnimationFrame(syncTextEditing));
