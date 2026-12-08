import {alignedVideoCrop, FPS, SIDE} from "./sentence-signal.js";
import {needsDetailReview} from "./sentence-camera.js";

export const LONG_GAP = 0.32, MIN_DURATION = 0.65;
const mean = values => values.reduce((sum,value)=>sum+value,0)/values.length;

// Compare the mouth centre to its surround to discount lighting and small tracking shifts.
export function mouthEvidence(pixels,previous){
  let n=0,sum=0,sumSq=0,delta=0,outerDelta=0,outCount=0;
  for(let y=12;y<76;y+=3) for(let x=8;x<80;x+=3){
    const i=y*SIDE+x,p=pixels[i],central=x>=17 && x<72 && y>=23 && y<65;
    if(central){n++;sum+=p;sumSq+=p*p;if(previous)delta+=p-previous[i];}
    else if(previous){outCount++;outerDelta+=p-previous[i];}
  }
  const luminance=sum/n,contrast=Math.sqrt(Math.max(0,sumSq/n-luminance*luminance));
  const innerShift=delta/n,outerShift=outCount?outerDelta/outCount:0;
  let residual=0,outer=0,mass=0,sx=0,sy=0,sxx=0,syy=0;
  for(let y=12;y<76;y+=3) for(let x=8;x<80;x+=3){
    const i=y*SIDE+x,p=pixels[i],central=x>=17 && x<72 && y>=23 && y<65;
    if(central){
      if(previous)residual+=Math.abs(p-previous[i]-innerShift);
      const weight=Math.max(0,luminance-p)/Math.max(12,contrast),u=(x-17)/55,v=(y-23)/42;
      mass+=weight;sx+=weight*u;sy+=weight*v;sxx+=weight*u*u;syy+=weight*v*v;
    }else if(previous)outer+=Math.abs(p-previous[i]-outerShift);
  }
  const motion=previous?Math.max(0,residual/n-0.42*outer/Math.max(1,outCount)):0;
  const cx=mass?sx/mass:0.5,cy=mass?sy/mass:0.5;
  const xSpread=mass?Math.sqrt(Math.max(0,sxx/mass-cx*cx)):0;
  const ySpread=mass?Math.sqrt(Math.max(0,syy/mass-cy*cy)):0;
  return {motion,contrast,luminance,v:[motion,contrast,mass/n,xSpread,ySpread,cy]};
}
function pointsForAlignment(points,history){
  history.push(points);if(history.length>5)history.shift();
  const smooth=points.map((p,i)=>p.map((_,j)=>mean(history.map(h=>h[i][j]))));
  const dx=mean(points.map((p,i)=>p[0]-smooth[i][0])),dy=mean(points.map((p,i)=>p[1]-smooth[i][1]));
  return smooth.map(([x,y])=>[x+dx,y+dy]);
}
export function sampledCrops(frames){
  const valid=frames.filter(f=>f.cut),first=frames[0].t,last=frames.at(-1).t;
  if(!valid.length || last<=first)return null;
  const count=Math.floor((last-first)*FPS+0.0001)+1,pixels=new Uint8Array(count*SIDE*SIDE);
  let j=0;
  for(let i=0;i<count;i++){
    const t=first+i/FPS;
    while(j+1<valid.length && Math.abs(valid[j+1].t-t)<Math.abs(valid[j].t-t))j++;
    pixels.set(valid[j].cut,i*SIDE*SIDE);
  }
  return {count,pixels};
}
export function windowQuality(frames,minimumDuration=MIN_DURATION){
  if(frames.length<2)return {ok:false,reason:"Too few camera frames."};
  const start=frames[0].t,end=frames.at(-1).t,duration=end-start;
  const valid=frames.filter(f=>f.cut),fps=(frames.length-1)/Math.max(0.001,duration),coverage=valid.length/frames.length;
  if(duration+0.0001<minimumDuration)return {ok:false,reason:"Movement was too brief for the sentence reader."};
  if(fps<15)return {ok:false,reason:"Fewer than 15 camera frames per second reached the reader."};
  if(frames.some(f=>f.multiple||f.multi))return {ok:false,reason:"More than one face appeared in this interval."};
  if(coverage<0.8 || !valid.length || valid[0].t-start>LONG_GAP || end-valid.at(-1).t>LONG_GAP ||
      valid.some((f,i)=>i>0 && f.t-valid[i-1].t>LONG_GAP))return {ok:false,reason:"There was a gap in usable mouth tracking."};
  if(valid.filter(f=>f.motion>=1.5).length<Math.max(3,Math.floor(frames.length*0.06)))return {ok:false,reason:"Too little change in the aligned mouth region."};
  return {ok:true,fps,coverage};
}

// The mouth pixels and short landmark history are scoped to a single camera stream.
export function createMouthSampler(context){
  let previous=null;
  const history=[];
  function reset(){previous=null;history.length=0;}
  function read(source,w,h,points,landmarks){
    const sample={cut:null,motion:0,contrast:null,v:null};
    if(!points){reset();return sample;}
    const {pixels,sourceCropWidthPx}=alignedVideoCrop(source,w,h,pointsForAlignment(points,history),landmarks,context);
    sample.sourceCropWidthPx=sourceCropWidthPx;
    sample.detailHold=needsDetailReview(points,sourceCropWidthPx);
    const evidence=mouthEvidence(pixels,previous);
    if(evidence.contrast>=5 && evidence.luminance>12 && evidence.luminance<244){
      Object.assign(sample,evidence,{cut:pixels});
      previous=pixels;
    }else previous=null;
    return sample;
  }
  return {read,reset};
}
