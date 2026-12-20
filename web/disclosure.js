// Animated <details> folding (Material 2 timing, see motion.css): the panel's height eases over 300 ms with the
// standard curve and clips its content, which moves with it in parallax: on expand it slides down into place from a
// little above (48px, whatever the panel's length) while the growing edge reveals it; on collapse it slides
// back up as the edge closes over it. Panels taller than the viewport clamp their animated travel just past the
// viewport bottom so long lists never reflow thousands of off-screen pixels, then settle to height: auto.
// Floating bodies (dropdown menus) do not change the layout: they fade in (120 ms) while growing from .8 (150 ms)
// out of the corner nearest their summary, and fade out in 75 ms.
(()=>{
 const STANDARD='cubic-bezier(0.4, 0, 0.2, 1)',DECELERATE='cubic-bezier(0, 0, 0.2, 1)',DURATION=300,LIFT=48,VIEWPORT_PAD=120;
 const reduced=()=>matchMedia('(prefers-reduced-motion: reduce)').matches;
 const bodiesOf=details=>[...details.children].filter(node=>node.localName!=='summary');
 const floating=bodies=>bodies.length&&bodies.every(node=>['absolute','fixed'].includes(getComputedStyle(node).position));

 function settle(details){
  const wasFolding=details.classList.contains('is-folding');
  details._foldAnimation?.cancel();
  details.classList.remove('is-closing','is-folding');details.style.overflow='';
  delete details._foldTarget;delete details._foldAnimation;delete details._foldSizes;
  if(wasFolding)details.dispatchEvent(new CustomEvent('rv:foldend',{bubbles:true}));
 }

 function animateDisclosure(details,opening=!(details._foldTarget??details.open)){
  if(opening===(details._foldTarget??details.open))return;
  const bodies=bodiesOf(details),summary=details.querySelector(':scope>summary');
  const startRect=details.getBoundingClientRect(),from=startRect.height,shown=bodies.map(node=>Number(getComputedStyle(node).opacity));
  const offsets=bodies.map(node=>{const t=getComputedStyle(node).transform;return t&&t!=='none'?new DOMMatrixReadOnly(t).m42:0});
  const midway=Boolean(details._foldAnimation);
  details._foldAnimation?.cancel();
  details._foldTarget=opening;
  // Labels and chevrons follow the target right away; [open] itself only drops when the motion ends.
  details.classList.toggle('is-closing',!opening);
  if(!opening&&bodies.some(node=>node.contains(document.activeElement)))summary?.focus({preventScroll:true});
  // rv:place: the body is laid out and not yet shown, so a menu can choose its side before its motion is measured.
  const place=()=>{if(opening)details.dispatchEvent(new CustomEvent('rv:place'))};
  const finish=()=>{details.open=opening;settle(details)};
  if(reduced()||!bodies.length){finish();place();return}

  const wasOpen=details.open;
  details.open=true;place();
  let animation;
  let motions;
  if(floating(bodies)){
   const anchor=summary?.getBoundingClientRect();
   motions=bodies.flatMap((node,i)=>{
    if(!opening)return [node.animate([{opacity:shown[i]},{opacity:0}],{duration:75,easing:'linear',fill:'both'})];
    const box=node.getBoundingClientRect(),x=anchor&&Math.abs(box.right-anchor.right)<Math.abs(box.left-anchor.left)?'right':'left',y=anchor&&box.top>=anchor.top?'top':'bottom';
    return [node.animate([{opacity:0},{opacity:1}],{duration:120,easing:'linear',fill:'both'}),
     node.animate([{transform:'scale(.8)',transformOrigin:`${y} ${x}`},{transform:'none',transformOrigin:`${y} ${x}`}],{duration:150,easing:DECELERATE,fill:'both'})];
   });
  }else{
   // Panels with an opaque elevated summary (--fold-shadow: 1, e.g. .log-route) clip via overflow:hidden and animate
   // only compositor-friendly transform + opacity on the body (no per-frame clip-path or dynamic box-shadow paints).
   const layered=Boolean(summary)&&getComputedStyle(details).getPropertyValue('--fold-shadow').trim()==='1';
   details.classList.add('is-folding');details.style.overflow='hidden';
   // Both ends are measured with as little layout as possible (each forced layout of a long list cost 15-65 ms on a
   // phone-speed CPU): at rest the current height is one end, the closed height is the summary plus the panel's own
   // padding and border, and only an unfold lays the opened content out once. A reversal reuses the ends it started with.
   const [closed,full]=details._foldSizes??(()=>{
    const box=getComputedStyle(details),own=['paddingTop','paddingBottom','borderTopWidth','borderBottomWidth'].reduce((sum,key)=>sum+(Number.parseFloat(box[key])||0),0);
    const head=summary?(()=>{const s=getComputedStyle(summary);return summary.getBoundingClientRect().height+(Number.parseFloat(s.marginTop)||0)+(Number.parseFloat(s.marginBottom)||0)})():0;
    const rawFull=wasOpen?from:details.getBoundingClientRect().height;
    const clamp=Math.max(head+own+160,(window.innerHeight||900)-startRect.top+VIEWPORT_PAD);
    return [head+own,Math.min(rawFull,clamp)];
   })();
   details._foldSizes=[closed,full];
   const startHeight=opening?from:Math.min(from,full),to=opening?full:closed;
   if(Math.abs(to-startHeight)<1){finish();return}
   // The list slides the same distance whatever its length: proportional offsets made long lists race by hundreds of
   // pixels as if they were scrolling.
   const lift=-LIFT,start=i=>offsets[i]||(opening?lift:0);
   // The height holds its end until [open] changes: without fill, a folded panel showed its full height for a frame
   // between the motion ending and the promise that closes it.
   motions=[details.animate([{height:startHeight+'px'},{height:to+'px'}],{duration:DURATION,easing:STANDARD,fill:'forwards'})];
   if(!layered){
    // The part moved above its resting place is clipped, so the content never slides over the summary.
    motions.push(...bodies.map((node,i)=>{const frame=y=>({transform:`translateY(${y}px)`,clipPath:`inset(${-y}px 0 0 0)`});
     return node.animate([frame(start(i)),frame(opening?0:lift)],{duration:DURATION,easing:STANDARD,fill:'forwards'})}));
   }else{
    // Summary sits above the body (z-index: 1) on an opaque surface and the card clips with overflow:hidden, so the
    // body slides and fades on the compositor without per-frame clip-path or blur-shadow repaints.
    motions.push(...bodies.map((node,i)=>node.animate([
     {transform:`translateY(${start(i)}px)`,opacity:midway?shown[i]:opening?0:1},
     {transform:`translateY(${opening?0:lift}px)`,opacity:opening?1:0}
    ],{duration:DURATION,easing:STANDARD,fill:'forwards'})));
   }
  }
  animation={cancel(){motions.forEach(motion=>motion.cancel())},finished:Promise.all(motions.map(motion=>motion.finished))};
  details._foldAnimation=animation;
  animation.finished.then(()=>{if(details._foldAnimation===animation)finish()}).catch(()=>{});
 }

 document.addEventListener('click',event=>{
  if(event.defaultPrevented||event.button)return;
  const summary=event.target.closest?.('summary'),details=summary?.parentElement;
  if(details?.localName!=='details'||details.querySelector(':scope>summary')!==summary)return;
  // Controls placed inside a summary keep their own click behaviour, as they do natively.
  if(event.target.closest('a,button,input,select,textarea,label')?.closest('summary')===summary)return;
  event.preventDefault();
  animateDisclosure(details);
 });

 window.addEventListener('toggle',event=>{
  const details=event.target;
  if(details?.localName!=='details')return;
  // Other code (outside clicks, Escape, menu actions) may close a panel directly; that wins over a running unfold.
  if(details._foldTarget===true&&!details.open)settle(details);
  // Measuring the closed height flips [open] twice in one task; the coalesced no-op event is not a real toggle.
  if(event.newState&&event.newState===event.oldState)event.stopImmediatePropagation();
 },true);

 // Detaching a page can cancel the animation before its finish handler runs.
 if(typeof onPageSuspend==='function')onPageSuspend(()=>{
  for(const details of document.querySelectorAll('details')){
   if(!details._foldAnimation)continue;
   details.open=Boolean(details._foldTarget);settle(details);
  }
 });

 window.rvDisclosure={animate:animateDisclosure};
})();
