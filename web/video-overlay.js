'use strict';
(()=>{
 const layer=document.getElementById('videoOverlay'),context=layer.getContext('2d'),video=document.getElementById('video'),button=document.getElementById('videoOverlayToggle'),status=document.getElementById('overlayStatus');
 // Colour strings by colour and alpha (to 0.001, as before): a frame builds hundreds of gradient stops from a few colours.
 const rgbaTables=new Map();
 const rgba=(hex,a)=>{
  let table=rgbaTables.get(hex);if(!table){const v=parseInt(hex.slice(1,7),16);table={prefix:`rgba(${v>>16},${v>>8&255},${v&255},`,alphas:[]};rgbaTables.set(hex,table)}
  const q=Math.round(Math.max(0,Math.min(1,a))*1000);return table.alphas[q]??=table.prefix+(q/1000).toFixed(3)+')';
 };
 // Gradients by their geometry and colours. A frame redrawn for motion (blinker, box fade, BSD: up to 30 times a second
 // on one model frame) draws the same road again; its gradients are reused instead of rebuilt (9 colour stops each).
 // Gradients belong to this canvas's context, which never changes; the cache is emptied when it grows past its size.
 const gradients=new Map(),NO_DASH=[];
 const cachedGradient=(key,make)=>{let g=gradients.get(key);if(!g){if(gradients.size>=192)gradients.clear();g=make();gradients.set(key,g)}return g};
 let boxOpacity=.3;
 const opacitySlider=document.getElementById('ccncOpacity'),opacityValue=document.getElementById('ccncOpacityValue');
 try{const saved=localStorage.getItem('roadviewer-ccnc-opacity');if(saved!==null&&Number.isFinite(Number(saved)))boxOpacity=Math.max(0,Math.min(1,Number(saved)))}catch{}
 const syncOpacity=()=>{opacitySlider.value=String(Math.round(boxOpacity*100));opacityValue.textContent=opacitySlider.value+'%'};
 syncOpacity();
 guardRangeSlider(opacitySlider,()=>{boxOpacity=Number(opacitySlider.value)/100;syncOpacity();render()},()=>{try{localStorage.setItem('roadviewer-ccnc-opacity',String(boxOpacity))}catch{}});
 // The car ahead in radar metres: the cluster TARGET, or without one (longitudinal control off) the cluster's FF car.
const carAheadDistance=frame=>{
 const road=frame.ccncRoad;
 if([1,3].includes(road?.target)&&road.distance>0&&road.distance<204.6)return road.distance;
 const ff=(frame.ccncTargets||[]).find(c=>c?.slot==='FF'&&c.x>0&&c.x<204.6);
 return ff?ff.x:null;
};
let bsdHeight=.8;
 const bsdSlider=document.getElementById('bsdHeight'),bsdValue=document.getElementById('bsdHeightValue');
 try{const saved=localStorage.getItem('roadviewer-bsd-height');if(saved!==null&&Number.isFinite(Number(saved)))bsdHeight=Math.max(0,Math.min(3,Number(saved)))}catch{}
 const syncBsdHeight=()=>{bsdSlider.value=String(Math.round(bsdHeight*100));bsdValue.textContent=bsdHeight.toFixed(2)+' m'};
 syncBsdHeight();guardRangeSlider(bsdSlider,()=>{bsdHeight=Number(bsdSlider.value)/100;syncBsdHeight();render()},()=>{try{localStorage.setItem('roadviewer-bsd-height',String(bsdHeight))}catch{}});
 let boxHeight=1.3;
 const boxHeightSlider=document.getElementById('ccncBoxHeight'),boxHeightValue=document.getElementById('ccncBoxHeightValue');
 try{const saved=localStorage.getItem('roadviewer-ccnc-box-height');if(saved!==null&&Number.isFinite(Number(saved)))boxHeight=Math.max(0,Math.min(3,Number(saved)))}catch{}
 const syncBoxHeight=()=>{boxHeightSlider.value=String(Math.round(boxHeight*100));boxHeightValue.textContent=boxHeight.toFixed(2)+' m'};
 syncBoxHeight();guardRangeSlider(boxHeightSlider,()=>{boxHeight=Number(boxHeightSlider.value)/100;syncBoxHeight();render()},()=>{try{localStorage.setItem('roadviewer-ccnc-box-height',String(boxHeight))}catch{}});
 // The box height and opacity only shape the 3D box: disabled (still shown) while 차량 박스 is off.
 const boxSwitch=document.getElementById('vehicleBoxes'),syncBoxControls=()=>{for(const id of ['ccncBoxHeight','ccncOpacity'])for(const control of [document.getElementById(id),document.getElementById(id+'Reset')])control.disabled=!boxSwitch.checked};
 syncBoxControls();boxSwitch.addEventListener('change',syncBoxControls);
 let enabled=true,raised=true,heightCm=60;
 try{const saved=localStorage.getItem('roadviewer-overlay-height-cm');if(saved!==null&&Number.isFinite(Number(saved)))heightCm=Math.max(0,Math.min(200,Math.round(Number(saved))))}catch{}
 const heightButton=document.getElementById('overlayHeight');
 try{raised=localStorage.getItem('roadviewer-overlay-height')!=='false'}catch{}
 heightButton.setAttribute('aria-pressed',String(raised));
 try{enabled=localStorage.getItem('roadviewer-video-overlay')!=='false'}catch{}
 button.setAttribute('aria-pressed',String(enabled));
 // Fade stays on the compositor; height interpolation shares the existing replay tick.
 let fade=null,heightMotion=null,displayHeight=raised?heightCm:0;
 layer.style.opacity=enabled?'1':'0';
 function currentHeight(){
  if(heightMotion){
   const p=motionAllowed()?Math.min(1,(performance.now()-heightMotion.start)/250):1;
   const eased=p*p*(3-2*p);
   displayHeight=heightMotion.from+(heightMotion.to-heightMotion.from)*eased;
   if(p===1)heightMotion=null;
  }
  return displayHeight;
 }
 function moveHeight(){
  const from=currentHeight(),to=raised?heightCm:0;
  heightMotion=motionAllowed()&&enabled&&!video.hidden&&from!==to?{from,to,start:performance.now()}:null;
  if(!heightMotion)displayHeight=to;
  render();
 }
 let lastRoadMotion=0,boxAnimating=false;
 window.renderVideoOverlayMotion=()=>{
  if(!data)return;const frame=data.frames[idx],signals=frame.roadSignals??frame.ccncRoad;
  const animated=enabled&&playing&&motionAllowed()&&((on('ccncTargets')&&boxAnimating)||(on('ccncRoad')&&(signals?.blinkerLeft||signals?.blinkerRight))||(on('bsdWalls')&&bsdHeight>0&&blindspotLevels(data.frames,idx,frame.t).some(v=>v>0)));
  if(heightMotion||animated&&performance.now()-lastRoadMotion>=1000/30){lastRoadMotion=performance.now();window.renderVideoOverlay(frame,frameAvailable(frame))}
 };
 matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change',()=>{
  if(!motionAllowed()){fade?.finish();currentHeight();render()}
 });
 // Display switches, read dozens of times a frame: the element is looked up again only if it was replaced.
 const switches=new Map(),on=id=>{let e=switches.get(id);if(!e?.isConnected){e=document.getElementById(id);switches.set(id,e)}return e.checked};
 function label(target){
  if(on('hideLabels'))return '';
  if(on('trackLabels'))return Number.isInteger(target.trackId)&&target.trackId>=0?String(target.trackId):'—';
  if(on('yRelLabels'))return (target.yRel??-target.y).toFixed(2)+'m';
  if(on('speedLabels')||on('relativeSpeedLabels')){
   const ego=data.frames[idx].egoSpeedKph,relative=Number.isFinite(target.vRel)?target.vRel*3.6:Number.isFinite(target.speedKph)&&Number.isFinite(ego)?target.speedKph-ego:null;
   const speed=Number.isFinite(target.speedKph)?target.speedKph:Number.isFinite(relative)&&Number.isFinite(ego)?ego+relative:null;
   const value=on('relativeSpeedLabels')?relative:speed;return Number.isFinite(value)?value.toFixed(1)+' km/h':'—';
  }
  return target.x.toFixed(1)+'m';
 }
 // The stage size, read when it changes (ResizeObserver below) rather than after the DOM writes of every draw.
 // On a phone or tablet the canvas is drawn at no more than OVERLAY_PIXELS: over a full-screen video on a large
 // high-density screen (a Fold's inner one: 933x704 at 2.6 = 4.5 million pixels) it halved the frame rate and dropped
 // video frames (measured on the device, full screen, 6 s each: 75 fps and 17 dropped frames at 4.5 MP, 105 and 1 at
 // 2.4 MP). Never under 1; mouse devices (desktop GPUs) keep the screen's own density.
 const OVERLAY_PIXELS=2.4e6,coarse=matchMedia('(pointer:coarse)');
 const overlayScale=(w,h)=>{const dpr=devicePixelRatio||1;return coarse.matches?Math.max(1,Math.min(dpr,Math.sqrt(OVERLAY_PIXELS/Math.max(1,w*h)))):dpr};
 // A ground label's width and where each letter's centre sits along it, kerning included (a letter's right edge is the
 // line's width up to it): one measureText per letter and prefix, so a label is measured once per font and text.
 const labelMetrics=new Map();
 function measureLabel(font,text){
  const key=font+'\n'+text;let m=labelMetrics.get(key);if(m)return m;
  context.save();context.font=font;
  const total=context.measureText(text).width,chars=[...text],centers=[];let prefix='';
  for(const ch of chars){prefix+=ch;centers.push(context.measureText(prefix).width-context.measureText(ch).width/2-total/2)}
  context.restore();
  if(labelMetrics.size>=256)labelMetrics.clear();m={total,chars,centers};labelMetrics.set(key,m);return m;
 }
 let stageSize=null,canvasCleared=true;const measureStage=()=>{const box=layer.parentElement;stageSize=[box.clientWidth,box.clientHeight]};
 window.renderVideoOverlay=(frame,available)=>{
  const height=currentHeight();boxAnimating=false;
  const off=!enabled&&!fade,missingWide=!off&&!video.hidden&&available&&videoSource==='wide'&&!frame.overlay?.wide;
  const hidden=off||video.hidden||missingWide;
  if(layer.hidden!==hidden)layer.hidden=hidden;
  const message=off?'':video.hidden?'영상이 있는 구간에서 표시됩니다.':
   !available?'이 구간에는 로그 데이터가 없습니다.':
   missingWide?'와이드 카메라 보정·센서 정보가 없습니다. 이전 변환 데이터는 로그 재분석이 필요합니다.':
   !frame.overlay?'카메라 보정·센서 정보가 없어 겹쳐 표시할 수 없습니다.':'';
  if(status.textContent!==message)status.textContent=message;
  if(hidden||message||!video.videoWidth||!video.videoHeight){
   if(!hidden&&!canvasCleared){if(!stageSize)measureStage();const [w,h]=stageSize;context.clearRect(0,0,w,h);canvasCleared=true}
   return;
  }
  if(!stageSize)measureStage();const [w,h]=stageSize,dpr=overlayScale(w,h);
  if(layer.width!==Math.round(w*dpr)||layer.height!==Math.round(h*dpr)){layer.width=Math.round(w*dpr);layer.height=Math.round(h*dpr)}
  context.setTransform(dpr,0,0,dpr,0,0);context.clearRect(0,0,w,h);canvasCleared=false;
  const ratio=Math.min(w/video.videoWidth,h/video.videoHeight),vw=video.videoWidth*ratio,vh=video.videoHeight*ratio,left=(w-vw)/2,top=(h-vh)/2;
  const xy=p=>[left+p[0]*vw,top+p[1]*vh];
  context.save();context.beginPath();context.rect(left,top,vw,vh);context.clip();
  // 노면 투영: road graphics are light laid on the road, not paint. They add to the picture (canvas 'lighter' among
  // themselves, CSS mix-blend-mode:screen against the video), each line is a thin bright core over wider, much fainter
  // passes of the same shape, and everything dims with distance and fades out at its ends. Ground glows are wider ground
  // ribbons, so they narrow with perspective by themselves. No shadowBlur or canvas filter: this redraws at 20 fps on phones.
  const proj=q=>q&&q.length===3&&q.every(Number.isFinite)&&q[2]>.1?xy([q[0]/q[2],q[1]/q[2]]):null;
  const extent=points=>{let lo=Infinity,hi=-Infinity;for(const p of points||[])if(p){if(p[1]<lo)lo=p[1];if(p[1]>hi)hi=p[1]}if(hi===-Infinity)return null;const near=Math.min(hi,top+vh),far=Math.max(lo,top);return [near,far,far]};
  // Brightness by height on screen: full at the near end (bottom of the picture), none at the line's own far end; a cut
  // end (before a lead car, say) still fades out over its last part instead of stopping hard.
  function fadeStyle([near,end,full],color,tail=.12){
   near=Math.round(near);end=Math.round(end);full=Math.round(full);
   if(near-end<1)end=near-1;
   return cachedGradient(`f${near},${end},${full},${color},${tail}`,()=>{
    const g=context.createLinearGradient(0,near,0,end),span=Math.max(1,near-full);
    for(let k=0;k<=8;k++){const pos=k/8,y=near+(end-near)*pos,c=Math.max(0,Math.min(1,(1-pos)/tail));g.addColorStop(pos,rgba(color,Math.max(0,Math.min(1,1-(near-y)/span))**.6*c*c*(3-2*c)))}
    return g;
   });
  }
  // A ribbon between two point rows, split where either row has a gap: each run is one polygon (left row out, right row back).
  function traceBand(left,right){
   const n=Math.min(left.length,right.length);let start=0;
   for(let i=0;i<=n;i++){
    if(i<n&&left[i]&&right[i])continue;
    if(i-start>1){context.moveTo(left[start][0],left[start][1]);for(let j=start+1;j<i;j++)context.lineTo(left[j][0],left[j][1]);for(let j=i-1;j>=start;j--)context.lineTo(right[j][0],right[j][1]);context.closePath()}
    start=i+1;
   }
  }
  function fillBand(left,right,style,alpha){context.fillStyle=style;context.globalAlpha=alpha;context.beginPath();traceBand(left,right);context.fill()}
  // Line widths are tuned for a picture about 900 px wide; on a phone's small picture the same widths read as thick, bright lines.
  const thin=Math.max(.5,Math.min(1,vw/900));
  function strokeLine(points,style,width,alpha,dash=NO_DASH,k=thin){
   context.beginPath();let connected=false;
   for(const p of points||[]){if(!p){connected=false;continue}if(connected)context.lineTo(p[0],p[1]);else context.moveTo(p[0],p[1]);connected=true}
   context.strokeStyle=style;context.lineWidth=width*k;context.globalAlpha=alpha;context.setLineDash(dash);context.lineCap='round';context.lineJoin='round';context.stroke();if(dash.length)context.setLineDash(NO_DASH);
  }
  // Same ribbon, k times as wide around its middle (screen space; a ribbon this narrow is locally affine).
  const widen=([l,r],k)=>[-1,1].map(sign=>l.map((a,i)=>{const b=r[i];if(!a||!b)return null;const c=[(a[0]+b[0])/2,(a[1]+b[1])/2];return [c[0]+sign*(a[0]-c[0])*k,c[1]+sign*(a[1]-c[1])*k]}));
  const middle=([l,r])=>l.map((a,i)=>a&&r[i]?[(a[0]+r[i][0])/2,(a[1]+r[i][1])/2]:null);
  // A line of light on the ground: nested ribbons, each wider and fainter (added up they fall off softly across the
  // line instead of showing flat stripes), the ribbon itself, then the 1 px core. `wide` is the outermost ribbon's width.
  // Eight thin steps: with four, the steps showed as separate lines where the ribbon is wide (next to the car). `slim`
  // narrows the ribbon first: the model's lane ribbon is wider than the paint, and filled whole it read as a painted bar.
  function lightBand(sides,core,color,alpha,range,{wide=3,body=.55,coreColor=color,coreWidth=1.6,slim=1,glow=.05,outline=0}={}){
   const style=fadeStyle(range,color);if(slim!==1)sides=widen(sides,slim);
   if(glow)for(let k=1;k<=8;k++)fillBand(...widen(sides,1+(wide-1)*k/8),style,glow*alpha);
   fillBand(...sides,style,body*alpha);if(outline){const l=sides[0].filter(Boolean),r=sides[1].filter(Boolean);if(l.length>1&&r.length>1){const ring=[...l,...r.reverse(),l[0]];strokeLine(ring,style,4.5,.13*outline*alpha);strokeLine(ring,style,2.2,.3*outline*alpha);strokeLine(ring,style,1,outline*alpha)}}if(coreWidth)strokeLine(core,coreColor===color?style:fadeStyle(range,coreColor),coreWidth,.95*alpha);
  }
  // Without ground ribbons (older data): the same passes as strokes.
  function lightLine(points,color,alpha=1,range=extent(points),dash=[],halo=true){if(!range)return;const style=fadeStyle(range,color);if(halo){strokeLine(points,style,9,.1*alpha,dash);strokeLine(points,style,3.6,.3*alpha,dash)}strokeLine(points,style,1.6,alpha,dash)}
  // A short mark at one distance (lead line or arc, vehicle mark, target bars): glow, halo and core, scaled by its size on screen.
  function lightMark(points,style,scale,alpha=1){strokeLine(points,style,16*scale,.06*alpha);strokeLine(points,style,9*scale,.12*alpha);strokeLine(points,style,4.5*scale,.3*alpha);strokeLine(points,style,1.4+.8*scale,alpha)}
  // The same mark with its glow in four even steps: lightMark's wide outer strokes showed as separate rings. The glow
  // reaches 12 (between lightMark's 9 and 16) and is as bright next to the core (about .42).
  function softMark(points,color,scale,alpha=1){
   for(let k=4;k>=1;k--)strokeLine(points,color,(3+9*k/4)*scale,.127*alpha);
   strokeLine(points,color,1.4+.8*scale,alpha);
  }
  const sideFade=(points,color)=>{let lo=Infinity,hi=-Infinity,y=null;for(const p of points)if(p){y??=p[1];if(p[0]<lo)lo=p[0];if(p[0]>hi)hi=p[0]}lo=Math.round(lo);hi=Math.round(hi);y=Math.round(y??0);return cachedGradient(`s${lo},${hi},${y},${color}`,()=>targetGradient(context,[lo-1,y],[hi+1,y],color))};
  // Ground labels (vehicles, lead distance) step down instead of overlapping each other.
  const placed=[];
  // Screen directions of the road plane at a ground point: one metre to the right, one metre towards the camera; and how
  // flat the road looks there (a metre along it on screen over a metre across it: about camera height / distance).
  const groundBasis=(C,S,F)=>{const p=proj(C),r=proj(C.map((v,k)=>v+S[k]*.3)),n=proj(C.map((v,k)=>v-F[k]*.3));if(!p||!r||!n)return null;
   const squash=Math.hypot(n[0]-p[0],n[1]-p[1])/Math.max(1e-3,Math.hypot(r[0]-p[0],r[1]-p[1]));
   const unit=(q,axis)=>{const d=[q[0]-p[0],q[1]-p[1]],l=Math.hypot(...d);return l<1e-3?null:d.map(v=>v/l*(d[axis]<0?-1:1))},u=unit(r,0),v=unit(n,1);if(!u||!v)return null;const lean=(d,along,limit)=>{const across=1-along,k=Math.max(-limit,Math.min(limit,d[across]/Math.max(1e-3,d[along]))),l=Math.hypot(1,k),out=[];out[along]=1/l;out[across]=k/l;return out};return [lean(u,0,.2),lean(v,1,.28),squash,proj(C.map((v,k)=>v+F[k]*400))]};  // far to the side the plane is nearly edge-on: the lean is limited so the letters stay readable
  // Near, text lies on the road like a decal: its baseline runs across the lane and each letter's uprights point at the
  // vanishing point (so they fan in and the line narrows at the top, as paint on the road does), 60% of its height (at
  // half, its 8 px letters snapped unevenly), out to 18 m (squash = camera height / distance = .068). Beyond it the text
  // stands up as it goes, upright and full height by 23 m (.053).
  // How flat the road looks at d metres from the camera is camera height / d. Labels lie or stand by this, not by the
  // projected basis: on a bend the road's direction turns sideways and its projection reads far less flat than it is
  // (a 30 m label lay down), and where the lane lines end short of the lead there is no basis at all (it jumped).
  const flatAt=(d,basis=null)=>{const h=data.frames[idx]?.cameraInfo?.height;if(!(Number.isFinite(d)&&d>0))return basis;const squash=(Number.isFinite(h)?h:1.22)/d;return basis?[basis[0],basis[1],squash,basis[3]]:[[1,0],[0,1],squash,null]};
  // Ground label size by distance from the camera: smaller as the car is further, on a log scale so it does not shrink
  // too fast (on a 900 px picture about 23 px at 6 m, 17 px at 15 m, 12 px from 30 m on; groundLabel scales it by 1.25).
  const labelSize=d=>Number.isFinite(d)&&d>0?Math.max(9.6,Math.min(18.4,18.4-5.5*Math.log(d/6))):13;
  function groundLabel(text,x,y,color,alpha=1,size=13,basis=null){size*=1.25*Math.max(.62,Math.min(1,vw/900));  // a phone's picture is small: the same text would cover the road
   const font=`700 ${size.toFixed(1)}px "Pretendard Variable", system-ui`,metrics=measureLabel(font,text),width=metrics.total+10;
   for(let i=0;i<4&&placed.some(r=>Math.abs(r[0]-x)<(r[2]+width)/2&&Math.abs(r[1]-y)<size+4);i++)y+=size+4;
   x=Math.max(left+4+width/2,Math.min(left+vw-4-width/2,x));placed.push([x,y,width]);
   // Text of light on the road: a faint wide stroke as its glow, then the letters.
   // The line stays level (a tilted baseline read as text climbing to one side); each letter only leans.
   const [,along,squash,vp]=basis||[[1,0],[0,1],null,null],u=[1,0],lie=Number.isFinite(squash)?smooth((squash-.053)/.015):.3,flat=.95-.35*lie;
   context.save();context.font=font;context.textAlign='center';context.textBaseline='middle';context.lineJoin='round';
   const glyphs=metrics.chars.map((ch,i)=>{
    const dx=metrics.centers[i],P=[x+u[0]*dx,y+u[1]*dx];
    let a=along;if(vp){const d=[P[0]-vp[0],P[1]-vp[1]];if(d[1]>1){const k=Math.max(-.6,Math.min(.6,d[0]/d[1])),l=Math.hypot(1,k);a=[k/l,1/l]}}
    // A shear, not a turn: every letter keeps the same height however far it leans.
    return [ch,P,[a[0]/a[1]*lie,1]];
   });
   const each=paint=>{for(const [ch,P,v] of glyphs){context.save();context.translate(...P);context.transform(u[0],u[1],v[0]*flat,v[1]*flat,0,0);paint(ch);context.restore()}};
   // A soft dark edge first: on bright paint or a lit road the light alone does not stand out.
   context.globalCompositeOperation='source-over';context.strokeStyle='rgba(3,9,16,.55)';context.lineWidth=size*.26;context.globalAlpha=alpha;each(ch=>context.strokeText(ch,0,0));
   context.globalCompositeOperation='lighter';context.strokeStyle=color;context.lineWidth=size*.32;context.globalAlpha=.14*alpha;each(ch=>context.strokeText(ch,0,0));
   context.fillStyle=color;context.globalAlpha=alpha;each(ch=>context.fillText(ch,0,0));context.restore();
  }
  // Where the lead mark (앞차거리) was drawn this frame: the FF vehicle at that distance is the same car, so its own ground
  // mark is left out and only one distance text is written (the vehicle's, when vehicle labels are on).
  // While a car slides from one slot to another its mark changes shape too (vehicle ring <-> lead mark) instead of
  // switching at once. leadShape: this frame's lead mark; merge: the sliding FF mark becomes it (it was not shown before).
  const ccncEntries=on('ccncTargets')?ccncBoxTransitions(data.frames,idx,t):[],MARK=33;let leadShape=null;
  const wasLead=(i,x)=>{const r=on('ccncRoad')?data.frames[i]?.ccncRoad:null;return !!r&&[1,3].includes(r.target)&&r.distance>0&&Math.abs(r.distance-x)<3};
  const blend=(a,b,k)=>a.map((p,i)=>[p[0]+(b[i][0]-p[0])*k,p[1]+(b[i][1]-p[1])*k]);
  // Blinker morph: each side's progress (0..1) from path chevrons to the >>> arrows, whether it is settling back (blinker
  // off), and when that movement began. The three arrows each belong to one chevron, picked when the movement began and
  // followed as it flows along the road (slots: their 6-point outlines now, same order as BLINKER_SHAPE; null: none).
  const stateAt=(duration,settle)=>['blinkerLeft','blinkerRight'].map(key=>on('ccncRoad')?blinkerMorphState(data.frames,idx,t,key,duration,settle):{progress:0,settling:false,start:null});
  let states=stateAt(BLINKER_MORPH,BLINKER_SETTLE),morph=states.map(s=>s.progress),settling=states.map(s=>s.settling),slots=[[null,null,null],[null,null,null]];
  // Settling back: the innermost arrow goes first, to the nearest chevron, the outermost last, to the farthest. Forming: the
  // nearest chevron goes first, to the outermost arrow. Arrow i (0 innermost) <-> chevron:
  const chevronOf=(i,side)=>settling[side]?i:2-i;
  // The k-th arrow to set off (k=0 is the outermost arrow, filled first, from the nearest chevron) starts after the ones
  // before it and eases in and out over its share of the progress. Settling back runs the other way.
  // Forming: a sine ease in and out (gentle start and finish, no sharp middle). Settling back: the arrow leaves gently and
  // spends longer slowing down before it lands (an ease that is quick through the middle and long at the landing end).
  const clamp01=v=>Math.max(0,Math.min(1,v)),inOut=v=>.5-.5*Math.cos(Math.PI*clamp01(v)),landing=v=>{const p=clamp01(v);return 1-Math.pow(1-(.5-.5*Math.cos(Math.PI*p)),1.6)};
  const ARROW_FADE=.35;  // share of an arrow's movement over which it turns from its chevron's look into the arrow's
  const ARROW_STAGGER=.18,arrowProgress=(progress,i)=>(progress-i*ARROW_STAGGER)/(1-2*ARROW_STAGGER);
  const arrowEase=(progress,i,back=false)=>{const p=arrowProgress(progress,i);return back?1-landing(1-p):inOut(p)};
  // paintChevron: set where the path is drawn (also used for the lifting arrows).
  // Switching straight from one side to the other (its arrows up, its blinker now off, the other side's on): the arrows
  // cross over at their own height instead of going back to the road while the others rise from it. The side going off is
  // no longer drawn; the side coming on forms from its arrows (in left-to-right order, so none passes another) and the
  // path chevrons stay hidden throughout.
  let transfer=null;
  {const lit=['blinkerLeft','blinkerRight'].map(k=>!!(frame.roadSignals??frame.ccncRoad)?.[k]);
   const slow=stateAt(1.3,1.6);  // the side going off may be on either clock (from chevrons, or springing out of the car)
   for(const to of [0,1]){const from=1-to,still=morph[from]>0||slow[from].progress>0,formed=settling[from]||slow[from].settling||morph[from]>=1;
    if(on('ccncRoad')&&lit[to]&&!lit[from]&&morph[to]>0&&!settling[to]&&still&&formed){
     transfer={from,to};states[from]={progress:0,settling:false,start:null};morph[from]=0;settling[from]=false}}}
  let leadMarkAt=null,paintChevron=null,targetLabelShown=false;const sameCar=t=>t?.slot==='FF'&&leadMarkAt!==null&&Math.abs((t.x||0)-leadMarkAt)<3;
  const road=on('ccncRoad')?frame.ccncRoad:null,o=frame.overlay,smooth=v=>{const c=Math.max(0,Math.min(1,v));return c*c*(3-2*c)};
  const fcwActive=frame.fcw===true||!!(typeof fcwSpanAt==='function'&&fcwSpanAt(frame.t));
  if(frame.valid){
   context.save();context.globalCompositeOperation='lighter';
   highlightBands(road).forEach((color,i)=>{if(!color)return;const l=(o.lanes[i]||[]).map(p=>p?xy(p):null),r=(o.lanes[i+1]||[]).map(p=>p?xy(p):null),range=extent(l.concat(r));if(range)fillBand(l,r,fadeStyle(range,color),.16)});
   function roadBands(bands,lines,confidence,baseColor,isLane=true){
    (lines||[]).forEach((points,i)=>{
     const style=laneAppearance(confidence(i),isLane);if(!style.width)return;
     const marking=isLane?laneMarkingStyle(frame,i):null,color=({'#4cd964':'#5fe0ae'})[marking?.color]||marking?.color||baseColor,dashes=marking?.type==='dashed'?o.laneDashBands?.[i]:null;
     const screen=(points||[]).map(p=>p?xy(p):null),range=extent(screen);if(!range)return;
     if(marking?.type==='hidden'){lightLine(screen,color,.3,range,[6,5],false);return}
     const wide=isLane?3:4.5;
     // Dashes keep a tight halo: a wide one around a short bar reads as a box.
     // All dashes of one lane share the same gradient and alpha, so batch fill and rim strokes into 4 calls total.
     if(dashes){
      const styleGrad=fadeStyle(range,color),alpha=style.edge,rings=[];
      context.fillStyle=styleGrad;context.globalAlpha=.34*alpha;context.beginPath();
      for(const dash of dashes){
       const sides=widen(dash.map(side=>side.map(p=>p?xy(p):null)),.8);
       traceBand(sides[0],sides[1]);
       const l=sides[0].filter(Boolean),r=sides[1].filter(Boolean);
       if(l.length>1&&r.length>1)rings.push([...l,...r.reverse(),l[0]]);
      }
      context.fill();
      if(rings.length){
       const outline=.55;
       for(const [w,a] of [[4.5,.13*outline*alpha],[2.2,.3*outline*alpha],[1,outline*alpha]]){
        context.beginPath();
        for(const ring of rings){context.moveTo(ring[0][0],ring[0][1]);for(let j=1;j<ring.length;j++)context.lineTo(ring[j][0],ring[j][1])}
        context.strokeStyle=styleGrad;context.lineWidth=w*thin;context.globalAlpha=a;context.setLineDash(NO_DASH);context.lineCap='round';context.lineJoin='round';context.stroke();
       }
      }
      return;
     }
     const sides=bands?.[i];
     if(sides?.length===2)lightBand(sides.map(side=>side.map(p=>p?xy(p):null)),screen,color,style.edge,range,{wide:wide*1.4,slim:.6,body:.4,glow:0,coreWidth:0,outline:.5});  // lanes and road edges alike: a band with a softly lit rim, no light outside it and no centre line
     else lightLine(screen,color,style.edge,range,[],!isLane);
    });
   }
   if(on('lanes'))roadBands(o.laneBands,o.lanes,i=>frame.lp[i],'#57d9b0');
   if(on('edges'))roadBands(o.edgeBands,o.edges,i=>edgeConfidence(frame.es[i]),'#ff5c5c',false);
   // The cluster TARGET (앞차거리): today's line, an arc on the ground, or nothing (setting 'leadMark', app.js).
   const sections=o.targetSections,trail=sections?.map(section=>targetSectionPoints(section))||[],target=sections?trail[0]:horizontalTargetLine(o.targetLine);
   const lead=[1,3].includes(road?.target)&&road.distance>0&&road.distance<204.6&&target?.length===2&&target.every(Boolean)?road.distance:null;
   const leadDrawn=lead!==null&&leadMark!=='off',gapValue=on('gapTarget')&&Number.isFinite(frame.gapTarget)&&frame.gapTarget>0,tooClose=leadDrawn&&gapValue&&lead<.85*frame.gapTarget;
   // Model path: projective samples, so any distance along it (lead cut, chevrons, target marks) is exact.
   const xs=o.pathX,P=o.pathProjection,N=o.pathSides,half=modelPathWidth/2;
   const pathAt=d=>{if(!xs||!P)return null;for(let i=1;i<xs.length;i++){if(!(xs[i-1]<=d&&d<=xs[i]&&xs[i]>xs[i-1])||!P[i-1]||!P[i]||!N?.[i-1]||!N[i])continue;const r=(d-xs[i-1])/(xs[i]-xs[i-1]),mix=(a,b)=>a.map((v,k)=>v+(b[k]-v)*r);return {c:mix(P[i-1],P[i]),n:mix(N[i-1],N[i]),f:P[i].map((v,k)=>(v-P[i-1][k])/(xs[i]-xs[i-1]))}}return null};
   const ground=(s,lateral,forward=0)=>proj(s.c.map((v,k)=>v+s.n[k]*lateral+(s.f?.[k]||0)*forward));
   if(on('modelPath')){
    if(P?.length){
     // With a lead the carpet stops at it instead of running through the car: the cluster TARGET, or without one
     // (longitudinal control off) the cluster's FF car, so the path still ends at the car ahead.
     const pathLead=lead??carAheadDistance(frame);
     const cut=pathLead!==null&&xs?pathLead+RADAR_TO_CAMERA:Infinity,samples=[];
     P.forEach((c,i)=>{if(c&&N?.[i]&&(!xs||xs[i]<cut))samples.push({c,n:N[i]})});
     if(Number.isFinite(cut)){const s=pathAt(cut);if(s)samples.push(s)}
     const sides=[-1,1].map(sign=>samples.map(s=>ground(s,sign*half))),full=extent(P.map(proj)),range=extent(sides[0].concat(sides[1]));
     if(range&&full){
      range[2]=full[2];
      const carpet=fadeStyle(range,fcwActive?'#ef4444':'#2f86e8',.2);fillBand(...sides,carpet,fcwActive?.28:.2);
      // Edge: a thin crisp line with a narrow halo; a little of its light spreads inward over the carpet's outer part.
      // Six nested strips per side, each 4.5% of the half width further in. The two sides never overlap and add up the same
      // ('lighter'), so each step fills both in one call, and each edge pass strokes both edges at once.
      const groundRow=lateral=>samples.map(({c,n})=>{const x=c[0]+n[0]*lateral,y=c[1]+n[1]*lateral,z=c[2]+n[2]*lateral;return Number.isFinite(x)&&Number.isFinite(y)&&Number.isFinite(z)&&z>.1?[left+x/z*vw,top+y/z*vh]:null});
      context.fillStyle=carpet;context.globalAlpha=.022;
      for(let k=1;k<=6;k++){context.beginPath();traceBand(sides[0],groundRow(-half*(1-.045*k)));traceBand(sides[1],groundRow(half*(1-.045*k)));context.fill()}
      const edges=[...sides[0],null,...sides[1]];strokeLine(edges,carpet,4.5,.2);strokeLine(edges,fadeStyle(range,fcwActive?'#fca5a5':'#cfe8ff',.2),1.3,.9);
      // Beyond the lead the path goes on as dashed edges to the end of the model's path, fading with distance. Inside the
      // lead car's outline (2.2 m wide, 1.7 m tall at its distance) the road is hidden by the car: the dashes there are faint.
      const far=xs?.at(-1)??0,ahead=Number.isFinite(cut)?pathBeyondLead(cut,far):[],at=pathAt(cut),up=o.heightDirection;
      if(ahead.length){
       const outline=at&&up?[[-1.1,0],[1.1,0],[1.1,1.7],[-1.1,1.7]].map(([lat,h])=>proj(at.c.map((v,k)=>v+at.n[k]*lat+up[k]*h))):null;
       const shape=()=>{context.beginPath();outline.forEach((q,i)=>i?context.lineTo(...q):context.moveTo(...q));context.closePath()};
       const dashes=dim=>{for(const [a,b,alpha] of ahead)for(const lat of [-half,half]){const p=[];for(let d=a;d<=b+1e-6;d+=.2){const s=pathAt(Math.min(d,far));p.push(s?ground(s,lat):null)}strokeLine(p,fcwActive?'#ef4444':'#4aa8ff',5,.16*alpha*dim);strokeLine(p,fcwActive?'#fecaca':'#cfe8ff',1.3,.8*alpha*dim)}};
       if(!outline)dashes(1);
       else{context.save();context.beginPath();context.rect(-1e4,-1e4,3e4,3e4);outline.forEach((q,i)=>i?context.lineTo(...q):context.moveTo(...q));context.closePath();context.clip('evenodd');dashes(1);context.restore();
        context.save();shape();context.clip();dashes(.3);context.restore()}
      }
      // Chevrons pointing forward, fixed to the road (distance travelled) so they flow past like lane dashes. They also
      // carry the drive state, each part keyed to data the log has:
      //  - slowing down: the light turns amber from the apex, deeper the harder the car slows (the lead glow's level);
      //  - longitudinal control not active (from the vehicle data, once loaded): not drawn (switching: see chevronAt);
      //  - standing still: they breathe slowly instead of flowing.
      // They start 5.5 m ahead and run to 30 m, fading from 20 m, ending 1 m short of the lead when it is nearer.
      const step=2.5,end=Math.min(Number.isFinite(cut)?cut-1:Infinity,xs?.at(-1)??0,30),phase=motionAllowed()?(((-(frame.odometer||0)*.4)%step)+step)%step:1.5;  // flowing at 40% of the car's own speed: at full speed it raced
      const warm=targetBrakeLevel(data.frames,idx),control=window.rvControlState?.(t)??null,still=Number.isFinite(frame.egoSpeedKph)&&frame.egoSpeedKph<.5;
      const breathe=still&&motionAllowed()?.55+.45*(.5+.5*Math.cos(t*Math.PI*2/2.4)):1;
      const tint=(base,k)=>mixColor(base,'#ffb257',Math.max(0,Math.min(1,k)));
      const radial=(c,r,stops)=>{const g=context.createRadialGradient(c[0],c[1],0,c[0],c[1],r);for(const [at,a,color] of stops)g.addColorStop(at,rgba(color,a));return g};
      // Slowing down tints the whole chevron, strongest at the apex but reaching the wing ends too.
      const fill=fcwActive?'#ef4444':tint('#43e7e0',warm*1.5),fillOut=fcwActive?'#ef4444':tint('#43e7e0',warm*1.15),edge=fcwActive?'#fca5a5':tint('#86fff0',warm*1.3),edgeOut=fcwActive?'#fca5a5':tint('#86fff0',warm*1.05);
      // One chevron at distance d: its outline on the road and how strongly it shows there.
      // Longitudinal control switching (unknown: drawn). On: they appear one after another from the nearest outwards (a
      // front moving out from 5.5 m at 30 m/s). Off: they go one after another from the farthest in (a front moving in
      // from 30 m at the same speed).
      const controlOn=control===null||control.on,since=control?.at==null?Infinity:t-control.at,drawn=controlOn||since<1;
      const chevronAt=d=>{
       const s=pathAt(d);if(!s)return null;
       const reveal=controlOn?smooth((5.5+30*since-d)/3):smooth((30-30*since-d)/3);
       let strength=d<end?smooth((d-5.5)/1.2)*smooth(end-d)*smooth((30-d)/10)*reveal*breathe:0;
       // As on the concept board: a band of even thickness in a wide shallow V, about 40% of the path's width.
       const row=back=>[-1,0,1].map(u=>ground(s,u*half*.4,-.52*Math.abs(u)-back)),thick=.4,front=row(0),rear=row(thick);
       if(![...front,...rear].every(Boolean))return null;
       // The wing ends run parallel to the path's edge lines on screen: the lower corner spreads outwards as the edge does.
       for(const k of [0,2]){const a=ground(s,(k-1)*half,-.52),b=ground(s,(k-1)*half,-.52-thick);if(a&&b)rear[k]=[front[k][0]+b[0]-a[0],front[k][1]+b[1]-a[1]]}
       return {front,rear,strength,fill,edge,fillOut,edgeOut,reach:Math.max(4,Math.hypot(front[2][0]-front[1][0],front[2][1]-front[1][1])),points:[rear[0],front[0],front[1],front[2],rear[2],rear[1]]};
      };
      // The arrows' chevrons, picked when the movement began and followed along the road since. Forming: the three nearest
      // chevrons then, with a short slide on the ground for the first. Settling back: the first will be about 7 m ahead when the
      // innermost arrow lands (the road keeps flowing meanwhile; landing time from the easing, distance from the speed then),
      // so the arrows land near, midway and far with no chevron skipped. Beyond the lead there is no place: that arrow comes
      // from (or goes into) the car instead. Each side has its own three: on a switch from one side to the other, the side
      // that began later takes the next three chevrons if its first pick would share one with the other side's.
      // A chevron is named by its place on the road (road: its distance ahead plus 40% of the odometer, constant as it flows).
      const landAt=7,phaseOf=odometer=>motionAllowed()?(((-odometer*.4)%step)+step)%step:1.5;
      const roadAt=odometer=>motionAllowed()?odometer*.4:0,now=roadAt(frame.odometer||0);
      const reachable=Math.min(Number.isFinite(cut)?cut-1:Infinity,xs?.at(-1)??0);
      const picks=[0,1].map(side=>{
       if(!(morph[side]>0))return null;
       const start=states[side].start,startFrame=start===null?frame:data.frames[nearest(start)],odometer=startFrame.odometer||0,startAt=5.5+phaseOf(odometer);
       const speed=motionAllowed()&&start!==null?Math.max(0,(startFrame.egoSpeedKph||0)/3.6*.4):0;
       const startReach=Math.min((carAheadDistance(startFrame)??Infinity)+RADAR_TO_CAMERA-1,startFrame.overlay?.pathX?.at(-1)??0);
       const back=settling[side],first=back?Math.round((landAt+speed*(1-2*ARROW_STAGGER)*BLINKER_SETTLE-startAt)/step):0;
       // Aim near the return point with room for the path chevron to stay visible before it lifts.
       const slide=back?0:Math.max(0,Math.min(1.2,landAt+.4-startAt,startReach-startAt-1));
       return {start:start??-Infinity,road:[first,first+1,first+2].map(id=>startAt+id*step+roadAt(odometer)),back,slide};
      });
      const same=(a,b)=>Math.abs(a-b)<step/2;
      if(picks[0]&&picks[1]){const later=picks[1].start>picks[0].start?1:0,other=picks[1-later];
       if(picks[later].road.some(u=>other.road.some(v=>same(u,v)))){picks[later].road=picks[later].road.map(u=>u+3*step);picks[later].slide=0}}
      if(controlOn)slots=picks.map((pick,side)=>pick?pick.road.map((u,i)=>{
       const d=u-now,landing=pick.back?landAt+step*i:d;  // approximate landing distance for the lead cutoff
       if(landing>=reachable)return null;
       const distance=Math.max(1,d);
       if(i!==0||pick.slide===0)return chevronAt(distance);
       const slideShare=pick.slide*.22;  // about 0.13 s on the road for a 1 m slide
       const offset=Math.min(pick.slide,Math.max(0,end-distance-1))*inOut(arrowProgress(morph[side],0)/slideShare);
       const chevron=chevronAt(distance+offset);
       return chevron?{...chevron,slideShare}:chevronAt(distance);
      }):[null,null,null]);
      paintChevron=(front,rear,reach,strength,fill,fillOut,edge,edgeOut)=>{
       // Fill: fainter than the edges. It holds its light from the apex over most of the wings (an eased curve, not a
       // straight fall) and eases down near the wing ends (about 0.87 of this radius) to a floor of a third, never clear.
       context.fillStyle=radial(front[1],reach*1.15,[[0,.9,fill],[.35,.87,fill],[.55,.8,fill],[.68,.66,fillOut],[.78,.5,fillOut],[.86,.38,fillOut],[.92,.32,fillOut],[1,.3,fillOut]]);context.globalAlpha=.32*strength;  // clearly fainter than the edges
       context.beginPath();[...front,...rear.slice().reverse()].forEach((p,i)=>i?context.lineTo(...p):context.moveTo(...p));context.closePath();context.fill();
       // Front edge: one line from tip to tip, falling to its lowest about 80% of the way out and holding it to the ends.
       const top=radial(front[1],reach*1.05,[[0,1,edge],[.4,.72,edge],[.76,.22,edgeOut],[1,.22,edgeOut]]);
       // Rear edge: lit at its middle, nearly gone a third of the way out, a faint trace beyond.
       const bottom=radial(rear[1],reach*1.05,[[0,.8,edge],[.33,.16,edgeOut],[1,.1,edgeOut]]);
       strokeLine(front,top,3,.07*strength);strokeLine(front,top,1.4,.17*strength);strokeLine(front,top,.8,.39*strength);
       // Every edge has the same widths (the rear's original, thinner ones): only the light differs (the rear dimmer), never the thickness.
       strokeLine(rear,bottom,3,.05*strength);strokeLine(rear,bottom,1.4,.12*strength);strokeLine(rear,bottom,.8,.27*strength);
       const ends=[front[0],rear[0],null,front[2],rear[2]];
       strokeLine(ends,top,1.4,.1*strength);strokeLine(ends,top,.8,.24*strength);
      };
      for(let d=5.5+phase;drawn&&!transfer&&d<end;d+=step){
       const c=chevronAt(d);if(!c||c.strength<=.01)continue;
       // A chevron whose arrow has set off is no longer on the road: it is that arrow now, lifting off in its own light
       // (below). The chevrons that are not one of a side's three fade out as its arrows form and fade back in as they
       // settle; the picked ones stay and flow until their turn.
       const u=d+now,ranks=picks.map(pick=>pick?pick.road.findIndex(v=>same(u,v)):-1);
       if([0,1].some(side=>ranks[side]>=0&&arrowEase(morph[side],2-chevronOf(ranks[side],side),settling[side])>0))continue;
       const keep=ranks.some(r=>r>=0)?1:Math.min(1,...[0,1].filter(side=>picks[side]).map(side=>settling[side]?smooth((1-morph[side])/.3):1-smooth(morph[side]/.3)));
       if(keep>.01)paintChevron(c.front,c.rear,c.reach,c.strength*keep,fill,fillOut,edge,edgeOut);
      }
     }
    }else if(o.path?.length)lightLine(o.path.map(p=>p?xy(p):null),fcwActive?'#ef4444':'#58b4ff');
   }
   // Target following distance: amber bars reaching in from both path edges, whenever longitudinal control is on (with
   // or without a lead, nearer or farther than it; unknown control: drawn). Off: none. They fade over 0.3 s as it switches.
   const gapControl=window.rvControlState?.(t)??null,gapSince=gapControl?.at==null?Infinity:t-gapControl.at;
   const gapAlpha=gapControl===null?1:gapControl.on?smooth(gapSince/.3):1-smooth(gapSince/.3);
   if(gapValue&&gapAlpha>.01){
    const s=pathAt(frame.gapTarget+RADAR_TO_CAMERA),l=s&&ground(s,-half),r=s&&ground(s,half);
    if(l&&r){
     const k=Math.max(.45,Math.min(1.25,Math.abs(r[0]-l[0])/220)),bar=(p,q)=>[p,[p[0]+(q[0]-p[0])*.17,p[1]+(q[1]-p[1])*.17]];
     for(const pts of [bar(l,r),bar(r,l)])softMark(pts,'#ffcc75',k,gapAlpha);
    }
   }
   if(leadDrawn){
    const color=fcwActive?'#ef4444':tooClose?'#ff5f5f':road.target===3?'#edf7ff':'#7be5ff',length=8*targetBrakeLevel(data.frames,idx),a=xy(target[0]),b=xy(target[1]);
    const scale=Math.max(.45,Math.min(1.25,Math.abs(b[0]-a[0])/220));
    // 호: the near half of a ring of light on the ground around the lead car's rear, as on the concept board: about the
    // car's width, its ends curling away from us around the car. arcAt(o): that arc moved o metres towards the car along the
    // path (the sections are 0.5 m apart, following its curve).
    const arcAt=o=>{
     const i=Math.floor(o/.5),r=o/.5-i,A=sections?.[i],B=sections?.[i+1];if(!A?.every(Boolean)||!B?.every(Boolean))return null;
     const C=A[0].map((v,k)=>v+(B[0][k]-v)*r),S=A[1].map((v,k)=>v+(B[1][k]-v)*r),F=A[0].map((v,k)=>(v-B[0][k])/.5),w=1.3,depth=1.1;
     const arc=Array.from({length:33},(_,j)=>{const a=Math.PI*j/32;return proj(C.map((v,k)=>v-S[k]*w*Math.cos(a)+F[k]*depth*(1-Math.sin(a))))});
     return arc.every(Boolean)?arc:null;
    };
    let mark=[a,b];
    const arcMark=leadMark==='arc'?arcAt(0):null;if(arcMark)mark=arcMark;
    // The deceleration glow spreads from the mark towards the car, in the mark's own shape: copies of the arc stepping
    // towards the car (or, for the line, lane-following strips), fading with distance. No full-canvas blur.
    if(arcMark){
     for(let o=0;o<length;o+=.125){
      const near=arcAt(Math.min(o+.125,length)),far=arcAt(o);if(!near||!far)break;
      context.fillStyle=sideFade(far,color);context.globalAlpha=.4*(1-(o+.0625)/length)**2;
      context.beginPath();[...far,...near.slice().reverse()].forEach((v,k)=>k?context.lineTo(...v):context.moveTo(...v));context.closePath();context.fill();
     }
    }else for(let i=1;i<trail.length&&((i-1)*.5)<length;i++){
     if(!trail[i-1]||!trail[i])break;
     const mix=(side,r)=>trail[i-1][side].map((v,k)=>v+(trail[i][side][k]-v)*r);
     for(let j=0;j<4;j++){
      const start=(i-1)*.5+j*.125,end=Math.min(start+.125,length);if(end<=start)break;
      const lo=j/4,hi=(end-(i-1)*.5)/.5,p=xy(mix(0,lo)),q=xy(mix(1,lo)),r=xy(mix(1,hi)),s=xy(mix(0,hi));
      context.fillStyle=targetGradient(context,[(p[0]+s[0])/2,(p[1]+s[1])/2],[(q[0]+r[0])/2,(q[1]+r[1])/2],color);
      context.globalAlpha=.4*(1-(start+end)/2/length)**2;
      context.beginPath();[p,q,r,s].forEach((v,k)=>k?context.lineTo(...v):context.moveTo(...v));context.closePath();context.fill();
     }
    }
    leadMarkAt=road.distance;
    const arriving=ccncEntries.find(e=>e.shift&&sameCar(e.target));
    leadShape={points:mark.length===MARK?mark:Array.from({length:MARK},(_,i)=>[a[0]+(b[0]-a[0])*i/(MARK-1),a[1]+(b[1]-a[1])*i/(MARK-1)]),color,scale,merge:!!arriving&&!wasLead(arriving.shift.index,arriving.shift.x)};
    if(!leadShape.merge)lightMark(mark,sideFade(mark,color),scale);
    // TARGET 라벨 on: this label names the lead and the same car's FF box label steps aside (off: the FF label shows).
    targetLabelShown=on('targetLabels');if(targetLabelShown)groundLabel(`TARGET · ${road.distance.toFixed(1)} m`,(a[0]+b[0])/2,Math.max(...mark.map(p=>p[1]))+10+9*scale,color,1,labelSize(road.distance+RADAR_TO_CAMERA),sections?.[0]?.every(Boolean)&&sections[1]?.every(Boolean)?flatAt(road.distance+RADAR_TO_CAMERA,groundBasis(sections[0][0],sections[0][1],sections[0][0].map((v,k)=>(v-sections[1][0][k])/.5))):flatAt(road.distance+RADAR_TO_CAMERA));
   }
   context.restore();
  }
  if(frame.valid&&on('bsdWalls')&&bsdHeight>0&&frame.overlay.heightDirection){
   // The car ahead ends the wall at its distance, as it ends the model path; without one it runs as far as the lane line is sampled.
   const ahead=carAheadDistance(frame),leadAt=ahead===null?Infinity:ahead+RADAR_TO_CAMERA;
   blindspotLevels(data.frames,idx,frame.t).forEach((amount,i)=>{
    if(!amount)return;
    const bottom=[],upper=[],direction=frame.overlay.heightDirection,xs=frame.overlay.blindspotX?.[i];
    let samples=frame.overlay.blindspotPaths?.[i]||[];
    if(Number.isFinite(leadAt)&&xs?.length===samples.length){
     const kept=[];
     for(let j=0;j<samples.length;j++){
      if(xs[j]<=leadAt){kept.push(samples[j]);continue}
      // Projective samples: the point at the lead between two samples is their linear mix.
      if(j&&samples[j-1]&&samples[j]){const r=(leadAt-xs[j-1])/(xs[j]-xs[j-1]);kept.push(samples[j-1].map((v,k)=>v+(samples[j][k]-v)*r))}
      break;
     }
     samples=kept;
    }
    samples.forEach(p=>{
     const q=p?.map((v,k)=>v+direction[k]*bsdHeight*amount);
     const valid=p&&p.every(Number.isFinite)&&p[2]>.1&&q.every(Number.isFinite)&&q[2]>.1;
     bottom.push(valid?xy([p[0]/p[2],p[1]/p[2]]):null);upper.push(valid?xy([q[0]/q[2],q[1]/q[2]]):null);
    });paintBlindspotWall(context,bottom,upper,amount,t,true);
    const wanted=left+vw*(i?.8:.2);let anchor=null;
    // Clip continuous upper edges, then interpolate at the desired screen x.
    // Picking a vertex makes the label jump whenever the nearest sample changes.
    if(on('bsdLabels'))for(let j=1;j<upper.length;j++){
     const a=upper[j-1],b=upper[j];if(!a||!b)continue;
     let lo=0,hi=1;
     for(const [axis,min,max] of [[0,left+12,left+vw-12],[1,top+40,top+vh-12]]){
      const delta=b[axis]-a[axis];
      if(delta===0){if(a[axis]<min||a[axis]>max)hi=-1;continue}
      const t0=(min-a[axis])/delta,t1=(max-a[axis])/delta;
      lo=Math.max(lo,Math.min(t0,t1));hi=Math.min(hi,Math.max(t0,t1));
     }
     if(lo>hi)continue;
     const ratio=Math.max(lo,Math.min(hi,b[0]===a[0]?lo:(wanted-a[0])/(b[0]-a[0])));
     const point=a.map((v,k)=>v+(b[k]-v)*ratio);
     if(!anchor||Math.abs(point[0]-wanted)<Math.abs(anchor[0]-wanted))anchor=point;
    }
    if(anchor){
     context.save();context.globalAlpha=amount;context.strokeStyle='#ffdd76';context.fillStyle='#ffdd76';context.lineWidth=1;
     const labelX=Math.max(left+85,Math.min(left+vw-85,anchor[0]+(i?-65:65)));
     context.beginPath();context.moveTo(...anchor);context.lineTo(anchor[0]+(i?-24:24),anchor[1]-24);context.lineTo(labelX,anchor[1]-24);context.stroke();
     // The dot's glow: faint wider discs under it, matching the 6 px shadowBlur's fall-off (a 6 px shadowBlur cost a blur pass on every redraw).
     for(const [r,a] of [[9,.03],[8,.02],[7,.04],[6,.05],[5,.09],[4,.1],[3,1]]){context.fillStyle=r===3?'#ffdd76':'#ffd24f';context.globalAlpha=amount*a;context.beginPath();context.arc(anchor[0],anchor[1],r,0,Math.PI*2);context.fill()}context.globalAlpha=amount;
     hudLabel(context,i?'우측 사각지대 감지':'좌측 사각지대 감지',labelX,anchor[1]-36,'#ffdd76',left+4,left+vw-4);context.restore();
    }
   });
  }
  // Blinker arrows (>>> / <<<), floating at a fixed place ahead of the car rather than on the lane lines. A fully formed side
  // is drawn as before, light running along the three arrows. While a side forms or settles back, each arrow morphs from its
  // own path chevron (the nearest to the outermost arrow, the next one coming in to the second, then the third) or, without
  // one (longitudinal control off, lead close), from a small chevron at the bottom of the picture as if coming out of the
  // car; with no chevron at all this runs more slowly.
  // The three arrows go one after another; each eases through the air on a straight path, outline and colour blending.
  {
   // Scale from the actual picture width, lifting larger arrows to leave room for the path below.
   const arrowScale=coarse.matches||document.fullscreenElement?1:Math.max(1,Math.min(2,vw/900));
   const arrowLeft=left+12,arrowRight=left+vw-12,arrowY=top+vh*(.66-.05*(arrowScale-1)),cx=left+vw/2,anchors=[[cx-vw*.16,arrowY],[cx+vw*.16,arrowY]];
   if(transfer)slots[transfer.to]=blinkerArrows(transfer.from,arrowLeft,arrowRight,arrowY,anchors,arrowScale).map(points=>({points,strength:1,fill:'#62edb9',edge:'#a0ffe1',transfer:true}));
   // A side with no chevron to come from springs out of the car, more slowly.
   {const slow=stateAt(1.3,1.6);for(const side of [0,1])if(!slots[side].some(Boolean)&&side!==transfer?.from){states[side]=slow[side];morph[side]=slow[side].progress;settling[side]=slow[side].settling}}
   drawBlinkers(context,on('ccncRoad')?{blinkerLeft:morph[0]>=1,blinkerRight:morph[1]>=1}:null,t,arrowLeft,arrowRight,arrowY,anchors,true,arrowScale);
   const springFrom=()=>{const y=top+vh*.985,w=vw*.035;return [[cx-w,y+w*.3],[cx-w,y],[cx,y-w*.45],[cx+w,y],[cx+w,y+w*.3],[cx,y-w*.15]]};
   for(const side of [0,1]){
    const progress=morph[side];if(!(progress>0&&progress<1))continue;
    context.save();context.lineWidth=1.5;context.lineJoin='round';
    blinkerArrows(side,arrowLeft,arrowRight,arrowY,anchors,arrowScale).forEach((target,i)=>{
     const order=2-i,eased=arrowEase(progress,order,settling[side]),pulse=blinkerPulse(t,i);if(eased<=0)return;  // still a chevron on the road (or nothing)
     const source=slots[side][chevronOf(i,side)],from=source?.points||springFrom(),start=source?source.strength:0;
     const e=source?.slideShare?inOut((arrowProgress(progress,order)-source.slideShare)/(1-source.slideShare)):eased;
     // From the car the arrow first heads straight ahead and then curves out to its place: its centre follows a quadratic
     // curve whose control point lies straight ahead of the start, at the target's height; the outline blends on the way.
     // From a chevron it moves straight.
     const centre=q=>q.reduce((c,p)=>[c[0]+p[0]/q.length,c[1]+p[1]/q.length],[0,0]),a0=centre(from),a1=centre(target),bend=[a0[0],a1[1]];
     const path=source?[a0[0]+(a1[0]-a0[0])*e,a0[1]+(a1[1]-a0[1])*e]:[0,1].map(k=>(1-e)*(1-e)*a0[k]+2*(1-e)*e*bend[k]+e*e*a1[k]);
     // Off a chevron the arrow is that chevron lifting away: it starts in the chevron's own light (fill and lit edges) and
     // turns into the arrow's look over the first part of the move (the reverse as it lands), one shape all the way.
     const points=target.map((p,j)=>[path[0]+(from[j][0]-a0[0])*(1-e)+(p[0]-a1[0])*e,path[1]+(from[j][1]-a0[1])*(1-e)+(p[1]-a1[1])*e]),crossing=!!source?.transfer,look=source&&paintChevron&&!crossing?smooth(e/ARROW_FADE):1,mix=(a,b)=>crossing?b:(a+(b-a)*e)*look;
     if(look<1){const [r0,f0,f1,f2,r2,r1]=points;context.save();context.globalCompositeOperation='lighter';paintChevron([f0,f1,f2],[r0,r1,r2],Math.max(4,Math.hypot(f2[0]-f1[0],f2[1]-f1[1])),start*(1-look),source.fill,source.fillOut,source.edge,source.edgeOut);context.restore()}
     context.beginPath();points.forEach((p,j)=>j?context.lineTo(...p):context.moveTo(...p));context.closePath();
     context.shadowBlur=0;context.fillStyle=mixColor(source?.fill||'#43e7e0','#62edb9',e);context.globalAlpha=mix(.3*start,.24*pulse);context.fill();
     context.shadowColor='#a0ffe1';context.shadowBlur=e>=1||crossing?4:0;context.strokeStyle=mixColor(source?.edge||'#86fff0','#a0ffe1',e);context.globalAlpha=mix(.4*start,pulse);context.stroke();
    });
    context.restore();
   }}
  // A vehicle (LF · FF · RF): a short arc of light on the ground around its rear and its label on the ground; with
  // 차량 박스 on, the 3D box stands on that mark as light: 1 px edges, brightest at the ground and fading upward (the top
  // nearly invisible), far face and depth edges dimmer, faces almost clear. LF/RF are dimmer than FF.
  function drawBox({marker,color,boxColor=color,target,height:growth,alpha:opacity,shift,truck,length,width,heightScale}){
   if(fcwActive&&target.slot==='FF')color=boxColor='#ef4444';
   const animatedHeight=boxHeight*growth*heightScale,boxes=on('vehicleBoxes'),dim=target.slot==='FF'?1:.65;
   if(!marker.box.every(p=>p?.length===3&&p.every(Number.isFinite)))return;
   const [b0,b1,b2]=marker.box,C=b0.map((v,k)=>(v+b1[k])/2),S=b0.map((v,k)=>(b1[k]-v)/CCNC_CAR_WIDTH),F=b0.map((v,k)=>(b2[k]-v)/CCNC_CAR_LENGTH);
   const up=b0.map((v,k)=>(marker.box[4][k]-v)/CCNC_REFERENCE_HEIGHT);
   // The projective basis is linear in metres. Scale about the rear centre before perspective division.
   const base=length===CCNC_CAR_LENGTH&&width===CCNC_CAR_WIDTH?marker.box.slice(0,4):[0,length].flatMap(d=>[-width/2,width/2].map(s=>C.map((v,k)=>v+F[k]*d+S[k]*s)));
   const lift=(p,h,direction=up)=>p.map((v,k)=>v+direction[k]*h);
   const corners=[...base,...base.map((p,i)=>lift(p,animatedHeight,marker.box[i+4].map((v,k)=>(v-marker.box[i][k])/CCNC_REFERENCE_HEIGHT)))].map(proj);
   if(!corners.every(Boolean))return;
   context.save();context.globalCompositeOperation='lighter';
   const scale=Math.max(.4,Math.min(1.3,Math.hypot(corners[1][0]-corners[0][0],corners[1][1]-corners[0][1])/110));
   const ring=(w,depth,back)=>Array.from({length:MARK},(_,i)=>{const a=Math.PI*i/(MARK-1);return C.map((v,k)=>v-S[k]*w*Math.cos(a)+F[k]*(depth*(1-Math.sin(a))-back))});
   const arc=ring(.6*width,1,.3),mark=arc.map(proj);
   const markAlpha=opacity*dim*(boxes?1:.4+.6*growth);
   let points=mark,tone=color,size=scale,strength=markAlpha,skip=sameCar(target);
   if(shift&&mark.every(Boolean)){
    if(skip&&leadShape){  // arriving at the lead: the ring grows into the lead mark (or dissolves into one already shown)
     points=blend(mark,leadShape.points,shift.k);tone=mixColor(color,leadShape.color,shift.k);size=scale+(leadShape.scale-scale)*shift.k;
     strength=leadShape.merge?markAlpha+(1-markAlpha)*shift.k:markAlpha*(1-shift.k);skip=false;
    }else if(shift.slot==='FF'&&wasLead(shift.index,shift.x)&&!skip){  // it was the lead and left: the lead mark's shape shrinks to the ring
     const wide=ring(1.3,1.1,0).map(proj),k=1-shift.k;if(wide.every(Boolean)){points=blend(mark,wide,k);tone=mixColor(color,'#7be5ff',k);strength=markAlpha+(opacity-markAlpha)*k}
    }
   }
   if(points.every(Boolean)&&!skip)lightMark(points,sideFade(points,tone),size,strength);
   if(boxes){
    const faces=(animatedHeight===0?[[0,1,3,2]]:[[0,1,5,4],[4,5,7,6],[1,3,7,5],[2,0,4,6],[3,2,6,7],[0,2,3,1]]).map(face=>{
     const points=face.map(i=>corners[i]),area=points.reduce((sum,p,i)=>{const q=points[(i+1)%points.length];return sum+p[0]*q[1]-q[0]*p[1]},0);
     return {face,points,front:animatedHeight===0||area<0};
    });
    // Faces: a faint wash rising from the ground (the opacity slider), front faces only so nothing stacks up.
    for(const {face,points,front} of faces){
     if(!front||boxOpacity<=0||animatedHeight===0)continue;
     const upper=face.filter(i=>i>=4),roof=upper.length===4;if(roof&&truck===1)continue;
     const ys=points.map(p=>p[1]),bottom=Math.max(...ys),oldTop=Math.min(...ys)-1;
     const top=truck>0&&upper.length>0?oldTop+(Math.max(...upper.map(i=>corners[i][1]))-oldTop)*truck:oldTop;
     if(top>=bottom)continue;
     const gradient=context.createLinearGradient(0,bottom,0,top);
     gradient.addColorStop(0,rgba(boxColor,(.35+.22*truck)*boxOpacity));gradient.addColorStop(1,rgba(boxColor,0));context.fillStyle=gradient;context.globalAlpha=opacity*dim*(roof?1-truck:1);
     context.beginPath();points.forEach(([x,y],i)=>i?context.lineTo(x,y):context.moveTo(x,y));context.closePath();context.fill();
    }
    const edges=new Map();
    for(const {face,front} of faces)face.forEach((a,i)=>{const b=face[(i+1)%face.length],key=[a,b].sort((a,b)=>a-b).join(':');edges.set(key,{a:Math.min(a,b),b:Math.max(a,b),front:front||edges.get(key)?.front})});
    for(const {a,b,front} of edges.values()){
     if(a>=4&&truck===1)continue;
     const base=opacity*dim*(front?1:.4*(1-.5*boxOpacity)),level=i=>i<4?.95:.1*(1-truck);
     const style=a<4&&b>=4?(()=>{const g=context.createLinearGradient(...corners[a],...corners[b]);g.addColorStop(0,rgba(boxColor,level(a)));g.addColorStop(1,rgba(boxColor,level(b)));return g})():rgba(boxColor,level(a));
     if(b<4)strokeLine([corners[a],corners[b]],style,3,.2*base);
     strokeLine([corners[a],corners[b]],style,1,base,[],1);  // already a hairline: 1 px on every picture size
    }
   }
   context.restore();
   const text=label(target),below=!boxes||on('boxLabelsBelow');
   if(on('boxLabels')&&text&&!(targetLabelShown&&sameCar(target))){
    if(below)groundLabel(`${target.slot} · ${text}`,(corners[0][0]+corners[1][0])/2,Math.max(...(mark.every(Boolean)?mark:corners.slice(0,4)).map(p=>p[1]))+10+9*scale,color,opacity,labelSize(target.x+RADAR_TO_CAMERA),flatAt(target.x+RADAR_TO_CAMERA,groundBasis(C,S,F)));
    else{context.save();context.globalAlpha=opacity;hudLabel(context,`${target.slot} · ${text}`,(corners[4][0]+corners[5][0])/2,Math.min(...corners.slice(4).map(p=>p[1]))-14,color,left+4,left+vw-4,true);context.restore()}
   }
  }
  if(on('ccncTargets')){
   const boxes=ccncEntries.slice().sort((a,b)=>b.target.x-a.target.x);
   boxAnimating=boxes.some(entry=>entry.animated);
   for(const entry of boxes)drawBox(entry);
  }
  // A detection on a drawn LF/FF/RF car (from its rear to its front, within its width and a little more: the radar often
  // sees the near corner) is that car: only a short tick on the ground where it is, no marker of its own.
  const onCar=(target,kind)=>{const x=target.x-(kind==='model'?RADAR_TO_CAMERA:0),y=target.y??-target.yRel;
   return ccncEntries.some(({target:car,length,width})=>Number.isFinite(car.x)&&Number.isFinite(car.y)&&x>car.x-1&&x<car.x+length&&Math.abs(y-car.y)<width/2+.4)};
  let markerFontSet=false;
  for(const marker of frame.overlay.markers){
   if(marker.kind==='ccnc')continue;
   let target,color='#81b5ff',shape='circle';
   if(marker.kind==='raw'){
    if(!on('liveTracks')||!frame.liveTracksValid)continue;
    target=frame.liveTracks[marker.index];
    if(on('hideScc')&&String(target?.source).toLowerCase()==='scc')continue;
    color='#78e9fa';shape='cross';
   }else{
    if(!frame.valid)continue;
    if(marker.kind==='radar'){
     target=frame.radarTargets[marker.index];const styles={center:['radarCenter','#d09aff'],left:['radarLeft','#ffda76'],right:['radarRight','#ff91b5']},style=styles[target?.group];
     if(!style||!on(style[0]))continue;color=style[1];shape='box';
    }else{
     if(!on('leads'))continue;
     target=marker.kind==='selected'?frame.selected:frame.leads[marker.index];
     if(marker.kind==='selected'){color=fcwActive?'#ef4444':'#eee7bc';shape='diamond'}
    }
   }
   if(!target)continue;
   if(onCar(target,marker.kind)){
    if(!marker.point)continue;const [gx,gy]=xy(marker.point);if(gx<left||gx>left+vw||gy<top||gy>top+vh)continue;
    context.globalAlpha=target.p<.5?.45:.9;context.strokeStyle=color;context.lineWidth=2;context.beginPath();context.moveTo(gx,gy+2);context.lineTo(gx,gy-5);context.stroke();context.globalAlpha=1;continue;
   }
   let point=marker.point;
   if(height>0){
    if(!marker.projection||!frame.overlay.heightDirection)continue;
    const projected=marker.projection.map((v,i)=>v+frame.overlay.heightDirection[i]*height/100);
    if(projected[2]<=.1)continue;
    point=[projected[0]/projected[2],projected[1]/projected[2]];
   }
   if(!point)continue;
   const [x,y]=xy(point);
   if(x<left||x>left+vw||y<top||y>top+vh)continue;
   context.globalAlpha=target.p<.5?.45:1;context.strokeStyle=color;context.lineWidth=2;context.beginPath();
   if(shape==='box')context.rect(x-7,y-10,14,10);
   else if(shape==='diamond'){context.moveTo(x,y-10);context.lineTo(x+6,y-5);context.lineTo(x,y);context.lineTo(x-6,y-5);context.closePath()}
   else if(shape==='cross'){context.moveTo(x-4,y-4);context.lineTo(x+4,y+4);context.moveTo(x-4,y+4);context.lineTo(x+4,y-4)}
   else context.arc(x,y-5,5,0,Math.PI*2);
   context.stroke();
   if(height>0){const [gx,gy]=xy(marker.point);context.beginPath();context.moveTo(x,y);context.lineTo(gx,gy);context.stroke()}
   // Labels: small, beside the marker; radar and model points only with 감지점 라벨, liveTracks with their own switch.
   if(marker.kind==='raw'?on('liveTrackLabels'):on('pointLabels')){
    const text=label(target);if(text){
     if(!markerFontSet){context.font='10px "Pretendard Variable", system-ui';context.textAlign='left';markerFontSet=true}
     context.lineWidth=3;context.strokeStyle='#000c';context.strokeText(text,x+9,y-3);context.fillStyle=color;context.fillText(text,x+9,y-3)}
   }
   context.globalAlpha=1;
  }
  context.restore();
 };
 heightButton.onclick=()=>{raised=!raised;heightButton.setAttribute('aria-pressed',String(raised));try{localStorage.setItem('roadviewer-overlay-height',String(raised))}catch{}moveHeight()};
 button.onclick=()=>{
  const opacity=layer.hidden?0:Number(getComputedStyle(layer).opacity);
  if(fade){fade.onfinish=null;fade.cancel();fade=null}enabled=!enabled;
  button.setAttribute('aria-pressed',String(enabled));
  try{localStorage.setItem('roadviewer-video-overlay',String(enabled))}catch{}
  layer.style.opacity=enabled?'1':'0';
  if(motionAllowed()&&!video.hidden){
   fade=layer.animate([{opacity},{opacity:enabled?1:0}],{duration:200,easing:'cubic-bezier(.4,0,.2,1)'});
   fade.onfinish=()=>{fade=null;render()};
  }
  render();
 };
 const heightDialog=document.getElementById('overlayHeightDialog'),settings=document.getElementById('overlayHeightSettings'),slider=document.getElementById('overlayHeightRange'),value=document.getElementById('overlayHeightValue');
 let oldOverflow='';
 const syncHeight=()=>{slider.value=String(heightCm);value.textContent=heightCm+' cm';heightButton.title='차량 위치 표식을 지면에서 '+heightCm+'cm 높이고 바닥까지 연결합니다.'};
 const setHeight=(cm,save=false)=>{heightCm=Math.max(0,Math.min(200,Math.round(Number(cm)||0)));syncHeight();if(save)try{localStorage.setItem('roadviewer-overlay-height-cm',String(heightCm))}catch{}moveHeight()};
 guardRangeSlider(slider,()=>setHeight(slider.value,false),()=>setHeight(slider.value,true));document.getElementById('overlayHeightReset').onclick=()=>setHeight(60,true);
 settings.onclick=()=>{if(heightDialog.open)return;oldOverflow=document.body.style.overflow;document.body.style.overflow='hidden';heightDialog.showModal();document.getElementById('overlayHeightClose').focus({preventScroll:true})};
 const closeHeight=()=>heightDialog.close();document.getElementById('overlayHeightClose').onclick=closeHeight;
 heightDialog.addEventListener('cancel',e=>{e.preventDefault();closeHeight()});
 heightDialog.addEventListener('close',()=>{document.body.style.overflow=oldOverflow;settings.focus({preventScroll:true})});
 heightDialog.addEventListener('click',e=>{if(e.target!==heightDialog)return;const r=heightDialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeHeight()});
 syncHeight();
 for(const id of ['ccncBoxHeight','ccncOpacity','modelPathWidth','bsdHeight'])document.getElementById(id+'Reset').onclick=()=>{
  const input=document.getElementById(id);input.value=input.defaultValue;input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
 };
 new ResizeObserver(()=>{measureStage();render()}).observe(layer.parentElement);
 video.addEventListener('loadedmetadata',()=>render());
 render();
})();
