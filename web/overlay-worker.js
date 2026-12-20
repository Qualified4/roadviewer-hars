'use strict';
importScripts('./overlay-renderer.js'+location.search);

const surface=new OffscreenCanvas(32,16),ctx=surface.getContext('2d'),paint=createOverlayPainter(ctx);
surface.addEventListener('contextlost',()=>postMessage({error:'context'}));

async function start(){
 const face=new FontFace('Pretendard Variable','url("./fonts/PretendardVariable-1.3.9.woff2?v=1.3.9")',{weight:'45 920',style:'normal'});
 self.fonts.add(await face.load());
 ctx.font='700 12px "Pretendard Variable"';
 const text='차량 123.4 m';
 ctx.fillText(text,0,12);
 surface.transferToImageBitmap().close();
 postMessage({ready:true,width:ctx.measureText(text).width});
}

let settings;
self.onmessage=({data:{epoch,seq,scene}})=>{
 const {width,height,dpr,t}=scene;
 if(scene.settings)settings=scene.settings;
 else scene.settings=settings;
 const start=performance.now();
 if(surface.width!==width||surface.height!==height){surface.width=width;surface.height=height}
 // transferToImageBitmap replaces the previous drawing buffer with a transparent one.
 ctx.setTransform(dpr,0,0,dpr,0,0);
 paint(scene);
 const draw=performance.now()-start,bitmap=surface.transferToImageBitmap();
 postMessage({epoch,seq,t,draw,bitmap},[bitmap]);
};
start().catch(()=>postMessage({error:'font'}));
