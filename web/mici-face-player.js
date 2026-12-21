// Plays the log's face inputs (data.faceSignals) onto a canvas. As a module worker it owns the page's canvas, so drawing
// the face (13-24 ms a frame on a phone) takes nothing from the video and the overlay; the page only sends the time.
// Where workers cannot draw, face-overlay.js runs the same class on the page.
const PREROLL=10;  // seconds of inputs the scenes need before a jump shows what the device showed

export class FacePlayer{
 #face;#canvas;#context;#track=null;
 #cursor=-1;#clock=NaN;  // the last sample stepped, and the log time stepped to
 #scene=-1;#told=-1;#onScene;  // the engine's scene after the last step, and the last one passed on
 constructor(face,canvas,onScene=()=>{}){this.#face=face;this.#canvas=canvas;this.#context=canvas.getContext('2d');this.#onScene=onScene}
 // Samples hold only what changed. Unchanged fields share their values, so a whole log costs little.
 open(source,startedAt){
  let held={};
  this.#track={hz:source.hz,start:source.t,mono:source.mono,startedAt,samples:source.samples.map(changes=>held={...held,...changes})};
  this.#clock=NaN;
 }
 #sampleTime(i){return this.#track.start+i/this.#track.hz}
 #monotonic(time){return this.#track.mono+time-this.#track.start}
 #step(time,i){
  const signals=this.#track.samples[i],wall=this.#track.startedAt;
  // The greeting at ignition depends on the hour, which the log keeps in UTC.
  if(signals.local_hour===undefined&&Number.isFinite(wall))signals.local_hour=new Date((wall+time)*1000).getHours();
  this.#scene=this.#face.step(this.#monotonic(time),signals);this.#clock=time;this.#cursor=i;
 }
 #advance(time){
  const {hz,start,samples}=this.#track,i=Math.max(0,Math.min(Math.floor((time-start)*hz+1e-6),samples.length-1));
  if(!(time>=this.#clock&&time-this.#clock<=1)){
   this.#face.restart();this.#cursor=-1;this.#clock=NaN;
   const from=time-PREROLL,first=samples[0];
   // A log that begins mid-drive: the car had been in its first state for a while. Without that the face would
   // greet the driver at the start of every segment.
   const ignition=first.started&&first.started_time>this.#monotonic(start)-PREROLL;
   if(from<start&&!ignition)for(let at=from;at<start;at+=1/hz)this.#step(at,0);
   this.#cursor=Math.max(0,Math.ceil((from-start)*hz))-1;
  }
  while(this.#cursor<i)this.#step(this.#sampleTime(this.#cursor+1),this.#cursor+1);
  if(time>this.#clock)this.#step(time,i);
 }
 #paint(){
  const {width,height}=this.#canvas;
  this.#context.clearRect(0,0,width,height);
  this.#face.render({x:0,y:0,width,height});
 }
 // The page hides the steering-limit prompt while the scene shows the yoke, as the device does.
 show(time){
  if(time===this.#clock)return;
  this.#advance(time);this.#paint();
  if(this.#scene!==this.#told)this.#onScene(this.#told=this.#scene);
 }
 // The picture goes; the next time shown starts over.
 clear(){this.#clock=NaN;this.#told=-1;this.#context.clearRect(0,0,this.#canvas.width,this.#canvas.height)}
 // A new size clears the canvas. The scene itself goes on from where it was.
 resize(width,height){
  if(this.#canvas.width===width&&this.#canvas.height===height)return;
  this.#canvas.width=width;this.#canvas.height=height;
  if(Number.isFinite(this.#clock))this.#paint();
 }
 free(){this.#face.free()}
}

if(typeof document==='undefined'){
 let library,module,player=null,time=null;
 const turn=new MessageChannel();
 const guard=run=>{try{run()}catch(error){postMessage({type:'failed',message:String(error)});close()}};
 // Times that arrive while a frame is drawn collapse into the latest one: a slow phone drops face frames, never lags.
 const flush=()=>{const at=time;time=null;if(at!==null)player.show(at)};
 turn.port1.onmessage=()=>guard(flush);
 const take={
  async load(message){
   module=message.module;library=await import('./mici-face.js'+location.search);
   new library.MiciFace(module,new OffscreenCanvas(1,1)).free();
   postMessage({type:'ready'});
  },
  canvas({canvas}){player=new FacePlayer(new library.MiciFace(module,canvas),canvas,scene=>postMessage({type:'scene',scene}))},
  open({source,startedAt}){time=null;player.open(source,startedAt)},
  show(message){if(time===null)turn.port2.postMessage(0);time=message.time},
  clear(){time=null;player.clear()},
  resize({width,height}){player.resize(width,height)},
 };
 self.onmessage=({data})=>{
  if(data.type==='load')take.load(data).catch(error=>postMessage({type:'failed',message:String(error)}));
  else guard(()=>take[data.type](data));
 };
}
