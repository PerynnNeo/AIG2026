import {alignedVideoCrop, FPS, SIDE} from "./sentence-signal.js";
import {needsDetailReview} from "./sentence-camera.js";

export const LONG_GAP = 0.32, MIN_DURATION = 0.65;
const mean = values => values.reduce((sum,value)=>sum+value,0)/values.length;

const surround = [], lips = [];
for(let y=13;y<76;y+=4)for(let x=9;x<80;x+=4){
  const region=x>=17 && x<72 && y>=23 && y<65?lips:surround;
  region.push(y*SIDE+x);
}
// Local averaging dampens sensor noise. Estimate camera drift and exposure
// on the surrounding face so an opening lip cannot align itself away.
function area(pixels,i){
  return (pixels[i]+pixels[i+1]+pixels[i+SIDE]+pixels[i+SIDE+1])/4;
}
function restMotion(current,previous){
  if(!previous)return 0;
  const reference=surround.map(i=>area(current,i));
  const n=surround.length,average=mean(reference);
  const variance=mean(reference.map(value=>(value-average)**2));
  function fit(dx,dy){
    const x=Math.floor(dx),y=Math.floor(dy),offset=y*SIDE+x;
    const u=dx-x,v=dy-y;
    function previousAt(i){
      i+=offset;
      if(!u && !v)return area(previous,i);
      return (1-v)*((1-u)*area(previous,i)+u*area(previous,i+1))+
        v*((1-u)*area(previous,i+SIDE)+u*area(previous,i+SIDE+1));
    }
    let sum=0,sumSq=0,cross=0;
    for(let k=0;k<n;k++){
      const value=previousAt(surround[k]);
      sum+=value;sumSq+=value*value;cross+=(reference[k]-average)*value;
    }
    const prevMean=sum/n,prevVariance=Math.max(0,sumSq/n-prevMean**2),cov=cross/n;
    const gain=prevVariance>12?Math.max(.75,Math.min(1.33,cov/prevVariance)):1;
    const offsetLight=average-gain*prevMean;
    const error=Math.max(0,variance+gain*gain*prevVariance-2*gain*cov);
    return {dx,dy,error,gain,offsetLight,previousAt};
  }
  let best=fit(0,0);
  for(const step of [1,.5]){
    const {dx,dy}=best;
    const radius=step===1?2:1;
    for(let y=-radius;y<=radius;y++)for(let x=-radius;x<=radius;x++){
      if((!x && !y) || best.error<.01)continue;
      const candidate=fit(dx+x*step,dy+y*step);
      if(candidate.error+.01<best.error)best=candidate;
    }
  }
  let lipChange=0,surroundChange=0;
  for(const i of lips)lipChange+=Math.abs(area(current,i)-best.gain*best.previousAt(i)-best.offsetLight);
  for(let k=0;k<n;k++)surroundChange+=Math.abs(reference[k]-best.gain*best.previousAt(surround[k])-best.offsetLight);
  // The neighbouring cheek and jaw participate in speech too. A full
  // subtraction can erase quiet articulation when the jaw moves with the lips.
  return Math.max(0,lipChange/lips.length-0.7*surroundChange/n);
}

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
  return {motion,endpointMotion:restMotion(pixels,previous),contrast,luminance,v:[motion,contrast,mass/n,xSpread,ySpread,cy]};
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
    const sample={cut:null,motion:0,endpointMotion:0,contrast:null,v:null};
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
