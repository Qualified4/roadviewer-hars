// Wait for layout prerequisites, not a guessed duration. Infinite status effects
// must keep running; they do not prevent geometry assertions from settling.
async function settleLayout(page,selector='html'){
 await page.locator(selector).waitFor({state:'visible'});
 await page.evaluate(async()=>{
  await document.fonts.ready;
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
 });
 await page.waitForFunction(selector=>{
  const root=document.querySelector(selector);
  return root&&!document.documentElement.classList.contains('rv-layout-transition')
   &&!root.matches('.is-closing')&&!root.querySelector('.is-closing')
   &&root.getAnimations({subtree:true}).every(animation=>animation.playState!=='running'||animation.effect.getTiming().iterations===Infinity);
 },selector);
}
// Wait until the elements matching `selector` keep the same boxes, font sizes and classes over consecutive frames with
// no finite animation or transition on them. Each check reads the boxes first: that runs layout, so styles that depend
// on it (container query units, a scrollbar coming or going) are resolved and their transitions exist before
// getAnimations() is asked. A fixed number of frames was not enough on a loaded machine: a transition that had not
// started yet read as its start value.
async function waitForSteadyLayout(page,selector,frames=3){
 await page.evaluate(()=>{window.rvSteady=null});
 await page.waitForFunction(([selector,frames])=>{
  const elements=[...document.querySelectorAll(selector)];
  const key=JSON.stringify([innerWidth,document.documentElement.clientWidth,elements.map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height,getComputedStyle(e).fontSize,e.className]})]);
  const moving=elements.some(e=>e.getAnimations().some(a=>a.playState!=='finished'&&a.playState!=='idle'&&a.effect?.getTiming().iterations!==Infinity));
  const last=window.rvSteady;window.rvSteady={key,count:!moving&&last?.key===key?last.count+1:0};
  return elements.length>0&&window.rvSteady.count>=frames;
 },[selector,frames],{polling:'raf'});
}
// Saved logs start with their route groups folded. Tests about the rows themselves (not folding) open every
// group as it is created, in every page of this browser; recording_names.cjs covers the folded default.
function openRouteGroups(browser){
 const newContext=browser.newContext.bind(browser);
 browser.newContext=async(...args)=>{
  const context=await newContext(...args);
  await context.addInitScript(()=>{
   const open=root=>root.querySelectorAll?.('details.log-route:not([open])').forEach(group=>{group.open=true});
   new MutationObserver(records=>records.forEach(r=>r.addedNodes.forEach(node=>{if(node.nodeType===1){if(node.matches('details.log-route'))node.open=true;open(node)}}))).observe(document,{childList:true,subtree:true});
  });
  return context;
 };
 return browser;
}
// The library is one page with in-page tabs (로그 · 업로드 · 저장공간 · 장치 · 설정).
async function showTab(page,tab){
 await page.locator('#tab-'+tab).click();
 await page.waitForFunction(tab=>document.getElementById('tab-'+tab)?.getAttribute('aria-selected')==='true',tab);
}
// Leaving a tab and coming back reloads it, like folding and unfolding the old panels did.
async function reopenTab(page,tab){await showTab(page,'logs');await showTab(page,tab)}
// With a mouse the controls over the video are up only while it moves there (replay_rendering.cjs checks that). Tests about
// anything else open their pages as on a screen without one: paused, the controls stay up.
function keepControls(browser){
 const newContext=browser.newContext.bind(browser);
 browser.newContext=async(...args)=>{
  const context=await newContext(...args);
  await context.addInitScript(()=>{const query=window.matchMedia.bind(window);window.matchMedia=q=>query(q==='(pointer:fine)'?'not all':q)});
  return context;
 };
 return browser;
}
async function assertRecordedTimeLayout(page){
 const assert=require('node:assert/strict');
 await page.locator('#recordedTime').waitFor({state:'visible',timeout:3000}).catch(async error=>{
  const geometry=await page.evaluate(()=>Object.fromEntries(['#recordedTime','#videoStage','.video-title','.video-hud','#videoMap','.video-tools','.video-fullscreen'].map(sel=>{
   const e=document.querySelector(sel);return [sel,[e.offsetLeft,e.offsetTop,e.offsetWidth,e.offsetHeight]];
  })));
  throw new Error(`recorded time geometry ${JSON.stringify(geometry)}`,{cause:error});
 });
 // It slides below the title and back as the controls come and go.
 await waitForSteadyLayout(page,'#recordedTime');
 const layout=await page.evaluate(()=>{
  const time=document.getElementById('recordedTime'),stage=time.parentElement;
  const box=time.getBoundingClientRect(),picture=stage.getBoundingClientRect();
  const turned=!!stage.closest('.is-turned');
  const localTop=turned?picture.right-box.right:box.top-picture.top,localLeft=turned?box.top-picture.top:box.left-picture.left;
  const title=stage.querySelector('.video-title').getBoundingClientRect(),shift=new DOMMatrix(getComputedStyle(time).transform);
  const titleBottom=turned?picture.right-title.left:title.bottom-picture.top,titleLeft=turned?title.top-picture.top:title.left-picture.left;
  const gap=stage.querySelector('.video-gap').getBoundingClientRect(),idle=!!stage.closest('.hud-idle');
  const onGap=!turned&&Math.min(gap.right,box.right)-Math.max(gap.left,box.left)>.5&&Math.min(gap.bottom,box.bottom)-Math.max(gap.top,box.top)>.5;
  const style=getComputedStyle(time),speed=getComputedStyle(stage.querySelector('.ego-speed'));
  const controls=['.video-title','.video-tools','.video-fullscreen'].map(sel=>Number(getComputedStyle(stage.querySelector(sel)).zIndex));
  const canvas=Number(getComputedStyle(stage.querySelector('#videoOverlay')).zIndex)||0;
  return {idle,titleBottom,titleLeft,onGap,shiftX:shift.e,shiftY:shift.f,localLeft,left:parseFloat(style.left),width:picture.width,localTop,top:parseFloat(style.top),fullscreen:!!document.fullscreenElement,
   text:time.textContent,zIndex:Number(style.zIndex),controls,canvas,pointerEvents:style.pointerEvents,numeric:style.fontVariantNumeric,
   background:style.backgroundColor,image:style.backgroundImage,border:style.borderWidth,boxShadow:style.boxShadow,
   backdrop:style.backdropFilter,stroke:style.webkitTextStrokeWidth,shadow:style.textShadow,speedShadow:speed.textShadow,color:style.color,speedColor:speed.color};
 });
 // With the controls up: right below the title, beside the gear and gap where a low picture has no room above them.
 // With the controls gone: the top left corner.
 if(layout.idle)assert.deepEqual([layout.shiftX,layout.shiftY],[0,0],'recorded time is back in the corner without the controls '+JSON.stringify(layout));
 else{
  assert(layout.localTop>=layout.titleBottom&&layout.localTop-layout.titleBottom<=8,'recorded time sits right below the title '+JSON.stringify(layout));
  assert(layout.shiftX>=0&&layout.shiftX<=102,'recorded time stays under the title '+JSON.stringify(layout));
  assert(!layout.onGap,'recorded time is clear of the gear and gap '+JSON.stringify(layout));
 }
 assert(Math.abs(layout.localLeft-layout.shiftX-layout.left)<1,'recorded time follows the local left inset '+JSON.stringify(layout));
 if(!layout.fullscreen)assert(Math.abs(layout.left-(layout.width<=520?8:12))<1,'recorded time sits in the top left corner '+JSON.stringify(layout));
 assert(Math.abs(layout.localTop-layout.shiftY-layout.top)<1,'recorded time follows the local top inset');
 if(!layout.fullscreen)assert(Math.abs(layout.top-8)<1,'recorded time is 8px below the picture top');
 assert.match(layout.text,/^\d{2}:\d{2}:\d{2}$/);
 assert(layout.zIndex>layout.canvas&&layout.controls.every(z=>layout.zIndex<z),'recorded time sits above the canvas and behind the controls');
 assert.equal(layout.pointerEvents,'none');
 assert.equal(layout.numeric,'tabular-nums');
 assert.equal(layout.background,'rgba(0, 0, 0, 0)');
 assert.equal(layout.image,'none');
 assert.equal(layout.border,'0px');
 assert.equal(layout.boxShadow,'none');
 assert.equal(layout.backdrop,'none');
 assert.equal(layout.stroke,'0px');
 assert.notEqual(layout.shadow,'none');
 assert.equal(layout.shadow,layout.speedShadow,'recorded time shares the ego speed text shadow');
 assert.equal(layout.color,layout.speedColor);
}
module.exports={keepControls,assertRecordedTimeLayout,settleLayout,waitForSteadyLayout,openRouteGroups,showTab,reopenTab};
