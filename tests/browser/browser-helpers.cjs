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
async function assertRecordedTimeLayout(page){
 const assert=require('node:assert/strict');
 await page.locator('#recordedTime').waitFor({state:'visible',timeout:3000}).catch(async error=>{
  const geometry=await page.evaluate(()=>Object.fromEntries(['#recordedTime','#videoStage','.video-title','.video-hud','#videoMap','.video-tools','.video-fullscreen'].map(sel=>{
   const e=document.querySelector(sel);return [sel,[e.offsetLeft,e.offsetTop,e.offsetWidth,e.offsetHeight]];
  })));
  throw new Error(`recorded time geometry ${JSON.stringify(geometry)}`,{cause:error});
 });
 const layout=await page.evaluate(()=>{
  const time=document.getElementById('recordedTime'),stage=time.parentElement;
  const box=time.getBoundingClientRect(),picture=stage.getBoundingClientRect();
  const turned=!!stage.closest('.is-turned'),center=r=>turned?r.top+r.height/2:r.left+r.width/2;
  const localTop=turned?picture.right-box.right:box.top-picture.top;
  const half=(turned?box.height:box.width)/2,width=turned?picture.height:picture.width;
  const rightObstacles=stage.closest('.hud-idle')?['#videoMap','.video-hud']:['#videoMap'];
  const edges=rightObstacles.map(sel=>stage.querySelector(sel)).filter(el=>el.checkVisibility()).map(el=>{
   const r=el.getBoundingClientRect();return turned?r.top-picture.top:r.left-picture.left;
  }).filter(edge=>edge<width/2+half+4);
  const expectedCenter=Math.min(width,...edges)/2;
  const collisions=[...document.querySelectorAll('.app-bar,.video-title,.video-hud,#videoMap,.video-tools,.video-fullscreen,.playback')]
   .filter(el=>(!document.fullscreenElement||document.fullscreenElement.contains(el))&&el.checkVisibility({opacityProperty:true})).filter(el=>{
    const r=el.getBoundingClientRect();
    return r.width>0&&r.height>0&&box.left<r.right&&box.right>r.left&&box.top<r.bottom&&box.bottom>r.top;
   }).map(el=>el.id||el.className);
  const rightOfTools=stage.closest('.media-shrunk')&&box.left>=stage.querySelector('.video-tools').getBoundingClientRect().right+3;
  const style=getComputedStyle(time),speed=getComputedStyle(stage.querySelector('.ego-speed'));
  return {offset:center(box)-center(picture)+width/2-expectedCenter,rightOfTools,collisions,localTop,
   hidden:time.classList.contains('no-room')||style.visibility!=='visible',text:time.textContent,zIndex:style.zIndex,pointerEvents:style.pointerEvents,numeric:style.fontVariantNumeric,
   background:style.backgroundColor,image:style.backgroundImage,border:style.borderWidth,boxShadow:style.boxShadow,
   backdrop:style.backdropFilter,stroke:style.webkitTextStrokeWidth,shadow:style.textShadow,speedShadow:speed.textShadow,color:style.color,speedColor:speed.color};
 });
 assert(Math.abs(layout.offset)<1||layout.rightOfTools,'recorded time is centered where there is space, including beside wrapped camera tools '+JSON.stringify(layout));
 assert.equal(layout.hidden,false);
 assert.match(layout.text,/^\d{2}:\d{2}:\d{2}$/);
 assert.equal(layout.zIndex,'4');
 assert.deepEqual(layout.collisions,[],'recorded time clears the controls and minimap');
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
 return layout;
}
module.exports={assertRecordedTimeLayout,settleLayout,waitForSteadyLayout,openRouteGroups,showTab,reopenTab};
