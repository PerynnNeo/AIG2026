export const LIP_ROOT = "https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/resolve/9359b251b8d9b8e2d63bada99013bb92eee3b087";
export const FACE_TEMPLATE = "https://huggingface.co/spaces/mpc001/auto_avsr/resolve/09481f3879d2c73a05cadc3ccf9b387dc44d6bff/pipelines/detectors/mediapipe/20words_mean_face.npy";
export const MEDIA_ROOT = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.20";
export const ORT_ROOT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/";
export const DETECTOR = "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";
export const SIDE=88, FPS=25, MAX_SECONDS=12, VOCAB=5049;
const mean=a=>a.reduce((s,n)=>s+n,0)/a.length;
export function readTemplate(buf){
  const src=new Uint8Array(buf),dv=new DataView(buf);
  if(src[0]!==147||String.fromCharCode(...src.slice(1,6))!=="NUMPY")throw Error("The face alignment template is invalid.");
  const major=src[6],offset=major===1?10:12;
  const n=major===1?dv.getUint16(8,true):dv.getUint32(8,true);
  if(n>2048||offset+n>=buf.byteLength)throw Error("The face alignment template was incomplete.");
  const header=new TextDecoder().decode(src.subarray(offset,offset+n));
  const format=header.match(/['"]descr['"]\s*:\s*['"]([<>=|])f([48])['"]/);
  if(!format || !/\(\s*68\s*,\s*2\s*,?\s*\)/.test(header))throw Error("The face alignment template has an unexpected shape.");
  const size=Number(format[2]),little=format[1]!==">",colMajor=/['"]fortran_order['"]\s*:\s*True/.test(header);
  function get(i,c){const pos=offset+n+(colMajor?c*68+i:i*2+c)*size;return size===4?dv.getFloat32(pos,little):dv.getFloat64(pos,little);}
  return [[36,42],[42,48],[31,36],[48,68]].map(([a,b])=>[0,1].map(c=>mean(Array.from({length:b-a},(_,k)=>get(a+k,c)))));
}
export function similarity(src,dst){
  const centre=p=>[mean(p.map(x=>x[0])),mean(p.map(x=>x[1]))];
  const [cx,cy]=centre(src),[dx,dy]=centre(dst);
  let a=0,b=0,den=0;
  src.forEach(([x,y],i)=>{const u=x-cx,v=y-cy,p=dst[i][0]-dx,q=dst[i][1]-dy;den+=u*u+v*v;a+=u*p+v*q;b+=u*q-v*p;});
  if(den<1e-6)throw Error("Face landmarks were too close together.");
  a/=den;b/=den;
  return {a,b,tx:dx-a*cx+b*cy,ty:dy-b*cx-a*cy};
}
export function alignedCrop(frame,points,ref){
  const {a,b,tx,ty}=similarity(points,ref),den=a*a+b*b;
  if(den<1e-6)throw Error("The mouth could not be aligned.");
  const [mx,my]=points[3],left=Math.round(a*mx-b*my+tx-48)+4,top=Math.round(b*mx+a*my+ty-48)+4;
  const {gray,w,h}=frame,out=new Uint8Array(SIDE*SIDE);
  const {scaleX=1,scaleY=1,offsetX=0,offsetY=0}=frame.samplePlane||{};
  for(let y=0;y<SIDE;y++)for(let x=0;x<SIDE;x++){
    const X=left+x-tx,Y=top+y-ty;
    const px=(a*X+b*Y)/den*scaleX+offsetX,py=(-b*X+a*Y)/den*scaleY+offsetY;
    const ix=Math.floor(px),iy=Math.floor(py);
    if(ix<0||iy<0||ix+1>=w||iy+1>=h)continue;
    const u=px-ix,v=py-iy,k=iy*w+ix;
    out[y*SIDE+x]=Math.round((1-v)*((1-u)*gray[k]+u*gray[k+1])+v*((1-u)*gray[k+w]+u*gray[k+w+1]));
  }
  return out;
}

// Retain a small native-resolution neighborhood while the offline take waits
// for future landmarks. The final centered 13-frame smoother can rotate and
// translate inside the guard band. Landmark coordinates stay in tracker space.
export function rehearsalSampleRect(width,height,trackingWidth,trackingHeight,points,reference){
  const {a,b}=similarity(points,reference),den=a*a+b*b;
  if(den<1e-6)throw Error("The mouth could not be aligned.");
  const [mx,my]=points[3],rx=width/trackingWidth,ry=height/trackingHeight;
  const half=(SIDE/2+24)*(Math.abs(a)+Math.abs(b))/den;
  const left=Math.max(0,Math.floor((mx-half)*rx)),right=Math.min(width,Math.ceil((mx+half)*rx));
  const top=Math.max(0,Math.floor((my-half)*ry)),bottom=Math.min(height,Math.ceil((my+half)*ry));
  const sw=right-left,sh=bottom-top;
  if(sw<2||sh<2)throw Error("The mouth is outside the camera picture.");
  const scale=Math.min(1,256/Math.max(sw,sh));
  const w=Math.max(2,Math.round(sw*scale)),h=Math.max(2,Math.round(sh*scale));
  const sx=w/sw,sy=h/sh;
  return {left,top,sw,sh,w,h,samplePlane:{
    scaleX:rx*sx,scaleY:ry*sy,offsetX:(0.5-left)*sx-0.5,offsetY:(0.5-top)*sy-0.5}};
}

// Track on a small image, then sample the model input from the original camera
// picture. drawImage applies both scales in one pass without enlarging a thumbnail.
export function alignedVideoCrop(source, trackingWidth, trackingHeight, points, reference, context) {
  const {a,b,tx,ty} = similarity(points, reference);
  const [mx,my] = points[3];
  const left = Math.round(a*mx-b*my+tx-SIDE/2);
  const top = Math.round(b*mx+a*my+ty-SIDE/2);
  context.setTransform(1,0,0,1,0,0);
  context.fillStyle = 'black';
  context.fillRect(0,0,SIDE,SIDE);
  context.setTransform(a,b,-b,a,tx-left,ty-top);
  context.drawImage(source,0,0,trackingWidth,trackingHeight);
  const width=source.displayWidth||source.videoWidth||source.width;
  const height=source.displayHeight||source.videoHeight||source.height;
  const sourceCropWidthPx=SIDE*Math.hypot(a*width/trackingWidth,b*height/trackingHeight)/(a*a+b*b);
  return {pixels:grayPixels(context.getImageData(0,0,SIDE,SIDE).data),sourceCropWidthPx};
}
export function grayPixels(rgba){
  const out=new Uint8Array(rgba.length/4);
  for(let j=0,i=0;j<out.length;j++,i+=4)out[j]=(77*rgba[i]+150*rgba[i+1]+29*rgba[i+2]+128)>>8;
  return out;
}
function smoothPoints(anchor,i){
  const radius=Math.min(6,i,anchor.length-1-i),win=anchor.slice(i-radius,i+radius+1);
  const v=anchor[i].map((_,k)=>[0,1].map(d=>mean(win.map(p=>p[k][d]))));
  const shift=[0,1].map(d=>mean(anchor[i].map(p=>p[d]))-mean(v.map(p=>p[d])));
  return v.map(p=>p.map((u,d)=>u+shift[d]));
}
function mouthChange(a,b){
  let sum=0,delta=0,n=0;
  for(let y=23;y<65;y+=2)for(let x=14;x<74;x+=2){delta+=a[y*SIDE+x]-b[y*SIDE+x];n++;}
  delta/=n;
  for(let y=23;y<65;y+=2)for(let x=14;x<74;x+=2)sum+=Math.abs(a[y*SIDE+x]-b[y*SIDE+x]-delta);
  return sum/n;
}
export function prepareUtterance(frames,reference){
  if(frames.length<2)throw Error("No usable video frames were captured. Try again in brighter light.");
  const t0=frames[0].t,duration=frames.at(-1).t-t0,measuredFPS=(frames.length-1)/duration;
  if(duration<0.65)throw Error("That take was too short. Capture a complete sentence.");
  if(duration>MAX_SECONDS+0.21)throw Error("Use one short sentence of up to 12 seconds per take.");
  if(!(measuredFPS>=15))throw Error("The camera delivered fewer than 15 frames per second. Improve lighting or close other camera apps.");
  if(frames.some((f,i)=>i>0&&(f.t<=frames[i-1].t||f.t-frames[i-1].t>0.32)))throw Error("The video skipped part of the sentence. Capture another take.");
  if(frames.some(f=>f.multi))throw Error("More than one face appeared. Record with one person in frame.");
  const good=frames.filter(f=>f.pts).length,coverage=good/frames.length;
  if(coverage<0.80)throw Error("Too much of the take was untracked. Face the camera with your mouth uncovered.");
  const grid=[],n=Math.min(Math.floor(duration*FPS)+1,MAX_SECONDS*FPS);let j=0;
  for(let i=0;i<n;i++){const t=t0+i/FPS;while(j+1<frames.length && Math.abs(frames[j+1].t-t)<Math.abs(frames[j].t-t))j++;grid.push(frames[j]);}
  const anchor=grid.map(f=>f.pts);
  if(!anchor.some(Boolean))throw Error("No face could be aligned in this take.");
  for(let i=0;i<anchor.length;){
    if(anchor[i]){i++;continue;}
    const first=i;while(i<anchor.length&&!anchor[i])i++;
    if(i-first>7)throw Error("The face tracker lost part of the sentence. Keep your mouth visible throughout.");
    const left=anchor[first-1]||anchor[i],right=anchor[i]||left;
    for(let k=first;k<i;k++){
      const u=(k-first+1)/(i-first+1);
      anchor[k]=left.map((p,a)=>p.map((v,d)=>v+(right[a][d]-v)*u));
    }
  }
  const pixels=new Uint8Array(n*SIDE*SIDE);let previous=null,active=0;
  for(let i=0;i<n;i++){
    const cut=alignedCrop(grid[i],smoothPoints(anchor,i),reference);pixels.set(cut,i*SIDE*SIDE);
    if(previous&&mouthChange(cut,previous)>=1.8)active++;previous=cut;
  }
  if(active<Math.max(3,Math.floor(n*0.07)))throw Error("The aligned mouth image barely changed. Try mouthing the sentence again.");
  return {pixels,count:n,duration,fps:measuredFPS,coverage,active};
}
export function decodeCTC(values,dims,tokens){
  if(tokens.length!==VOCAB || dims.at(-1)!==VOCAB || values.length%VOCAB)throw Error("The lip reader returned an unexpected vocabulary shape.");
  const steps=values.length/VOCAB;if(!steps)throw Error("The lip reader produced no frames.");
  let prev=-1,run=null;const pieces=[];
  for(let t=0;t<steps;t++){
    const off=t*VOCAB;let best=0;
    for(let v=1;v<VOCAB;v++)if(values[off+v]>values[off+best])best=v;
    const prob=Math.exp(Math.min(0,values[off+best]));
    if(best!==prev){
      run=null;
      if(best!==0 && best!==VOCAB-1){
        const p=tokens[best];
        if(typeof p==="string"&&p!=="<unk>"){run={p,start:t,end:t,peak:prob};pieces.push(run);}
      }
    }else if(run){run.end=t;run.peak=Math.max(run.peak,prob);}
    prev=best;
  }
  const words=[];let current=null;
  for(const part of pieces){
    const startWord=part.p.startsWith("▁"),letter=part.p.replaceAll("▁"," ");
    if(startWord||!current){current={text:"",start:part.start,end:part.end,peaks:[]};words.push(current);}
    current.text+=letter.trimStart();current.end=part.end;current.peaks.push(part.peak);
  }
  const timed=words.filter(w=>w.text).map(w=>({text:w.text,start:w.start/FPS,end:(w.end+1)/FPS,score:mean(w.peaks)}));
  return {text:timed.map(w=>w.text).join(" "),words:timed,steps};
}

