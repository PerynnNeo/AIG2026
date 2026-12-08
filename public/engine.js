"use strict";
const SpeechMatch = (() => {
  const SIZE = 32, MIN_TAKES = 3, MIN_GAP = 0.18;
  const modes = {
    mesh: {name:"Face landmarks", names:["Lip opening","Mouth width","Lip roundness","Chin position"], units:["eye spans","eye spans","height / width","eye spans"], scales:[0.10,0.16,0.33,0.14]},
    patch: {name:"Guided mouth crop", names:["Dark-region height","Dark-region width","Dark-area fraction","Vertical centre"], units:["crop heights","crop widths","fraction of crop","crop heights"], scales:[0.24,0.25,0.24,0.19]}
  };
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const average = a => a.reduce((s,x)=>s+x,0)/a.length;
  function median(a) {
    const v=a.slice().sort((x,y)=>x-y), n=v.length;
    return n%2?v[(n-1)/2]:(v[n/2-1]+v[n/2])/2;
  }
  const norm = v => Math.sqrt(average(v.map(x=>x*x)));
  const validVec = v => Array.isArray(v)&&v.length===4&&v.every(Number.isFinite);
  function prepare(frames, mode) {
    const good=frames.filter(f=>validVec(f.v)), span=frames.length?frames.at(-1).t-frames[0].t:0;
    const stats={total:frames.length,valid:good.length,fraction:good.length/Math.max(1,frames.length),fps:span>0?(frames.length-1)*1000/span:0,window:span,peak:0,activeMs:0};
    const fail=reason=>({ok:false,reason,stats});
    if (good.length<12 || stats.fraction<0.8) return fail("Too few usable frames. Face the camera and keep your mouth visible.");
    if (stats.fps<8 || good.some((f,i)=>i&&f.t-good[i-1].t>330)) return fail("The video skipped frames. Close other camera apps and try again.");
    const t0=frames[0].t, neutral=good.filter(f=>f.t<=t0+270);
    if(neutral.length<3) return fail("The start of the take is missing. Hold still until the cue appears.");
    const base=[0,1,2,3].map(k=>median(neutral.map(f=>f.v[k])));
    const z=good.map(f=>f.v.map((x,k)=>(x-base[k])/modes[mode].scales[k]));
    const smooth=z.map((a,i)=>a.map((v,k)=>(z[Math.max(0,i-1)][k]+2*v+z[Math.min(i+1,z.length-1)][k])/4));
    const movement=smooth.map(norm), noise=median(movement.filter((_,i)=>good[i].t<=t0+270));
    stats.peak=Math.max(...movement);
    const gate=Math.max(0.12,noise*4,stats.peak*0.13);
    const indices=movement.map((v,i)=>v>=gate&&good[i].t>=t0+270?i:-1).filter(i=>i>=0);
    if(stats.peak<0.23 || indices.length<3) return fail("Too little mouth movement was measured. Keep still first, then mouth the cue once.");
    const i0=Math.max(0,indices[0]-1), i1=Math.min(good.length-1,indices.at(-1)+1);
    const begin=good[i0].t, end=good[i1].t; stats.activeMs=end-begin;
    if(stats.activeMs<180) return fail("Movement was too brief to compare. Try a complete cue.");
    const seq=[]; let j=i0;
    for(let n=0;n<SIZE;n++){
      const t=begin+(end-begin)*n/(SIZE-1);
      while(j+1<i1 && good[j+1].t<t) j++;
      const next=Math.min(j+1,i1), f=clamp((t-good[j].t)/Math.max(1,good[next].t-good[j].t),0,1);
      seq.push(smooth[j].map((x,k)=>x+(smooth[next][k]-x)*f));
    }
    return {ok:true,stats,trace:{seq,ms:stats.activeMs,mode}};
  }
  function align(a,b,details=false) {
    const n=a.seq.length,m=b.seq.length,band=Math.max(Math.abs(n-m),Math.ceil(Math.max(n,m)*0.25));
    const cost=Array.from({length:n+1},()=>new Float64Array(m+1).fill(Infinity));
    const prev=Array.from({length:n+1},()=>new Uint8Array(m+1)); cost[0][0]=0;
    for(let i=1;i<=n;i++)for(let j=Math.max(1,i-band);j<=Math.min(m,i+band);j++){
      const d=norm(a.seq[i-1].map((v,k)=>v-b.seq[j-1][k]));
      let p=cost[i-1][j-1],step=0;
      if(cost[i-1][j]<p){p=cost[i-1][j];step=1;}
      if(cost[i][j-1]<p){p=cost[i][j-1];step=2;}
      cost[i][j]=p+d;prev[i][j]=step;
    }
    let i=n,j=m,length=0;const paths=Array.from({length:n},()=>[]),errors=[0,0,0,0];
    while(i>0&&j>0){length++;
      if(details){paths[i-1].push(j-1);a.seq[i-1].forEach((v,k)=>errors[k]+=Math.abs(v-b.seq[j-1][k]));}
      const step=prev[i][j];if(step!==2)i--;if(step!==1)j--;
    }
    const durationPenalty=0.08*Math.abs(Math.log(Math.max(1,a.ms)/Math.max(1,b.ms)));
    const distance=cost[n][m]/length+durationPenalty;
    return details?{distance,ref:paths.map(p=>[0,1,2,3].map(k=>average(p.map(q=>b.seq[q][k])))),errors:errors.map(e=>e/length),durationPenalty}:distance;
  }
  const nearestTwo = a => average(a.slice().sort((x,y)=>x-y).slice(0,2));
  function modelFrom(bank) {
    return Object.entries(bank).filter(([,takes])=>takes.length>=MIN_TAKES).map(([id,takes])=>{
      const loo=takes.map((t,i)=>nearestTwo(takes.filter((_,j)=>i!==j).map(other=>align(t,other))));
      return {id,takes,limit:clamp(0.10+2*median(loo),0.18,0.80)};
    });
  }
  function classify(prep,model,{allowSingle=false}={}) {
    if(!prep.ok) return {state:"retry",reason:prep.reason,ranks:[]};
    if(model.length<2 && !(allowSingle && model.length===1)) return {state:"untrained",reason:"Teach at least two different cues, with three usable takes each.",ranks:[]};
    const ranks=model.map(c=>{
      const d=c.takes.map(t=>align(prep.trace,t)),min=Math.min(...d);
      return {id:c.id,d:nearestTwo(d),limit:c.limit,n:c.takes.length,best:c.takes[d.indexOf(min)]};
    }).sort((a,b)=>a.d-b.d);
    const [a,b]=ranks;
    if(!b){
      // A single enrolled movement has no competing label. Offer only a close suggestion.
      a.limit=Math.min(a.limit,0.25);
      const close=a.d<=a.limit;
      return {state:close?"candidate":"unknown",reason:close?"Similar to your enrolled takes. Check the exact message before using it.":"The movement was outside the single cue's distance limit.",
        ranks,gap:null,alignment:align(prep.trace,a.best,true)};
    }
    const gap=(b.d-a.d)/Math.max(b.d,1e-8);
    let state="match",reason="Within the learned distance limit and clearly ahead of the next cue.";
    if(a.d>a.limit){state="unknown";reason="Even the closest cue was outside its distance limit.";}
    else if(gap<MIN_GAP){state="ambiguous";reason="The two closest cues are too similar to choose between.";}
    return {state,reason,ranks,gap,alignment:align(prep.trace,a.best,true)};
  }
  function quickEndpoint(frames,mode) {
    if(frames.length<12)return false;
    const start=frames[0].t,end=frames.at(-1).t;
    if(end-start<1000 || !validVec(frames.at(-1).v))return false;
    const rest=frames.filter(f=>f.t-start<=270 && validVec(f.v));
    if(rest.length<3 || rest.at(-1).t-rest[0].t<160)return false;
    const center=[0,1,2,3].map(k=>median(rest.map(f=>f.v[k])));
    const level=f=>norm(f.v.map((v,k)=>(v-center[k])/modes[mode].scales[k]));
    const noise=median(rest.map(level));
    if(noise>0.12)return false;
    const after=frames.filter(f=>f.t-start>=440 && validVec(f.v));
    const moving=after.filter(f=>level(f)>=Math.max(0.23,noise*5));
    if(moving.length<3 || moving.at(-1).t-moving[0].t<180)return false;
    const tail=frames.filter(f=>f.t>=end-400);
    return tail.length>=4 && end-tail[0].t>=300 && tail[0].t>moving.at(-1).t &&
      tail.every((f,i)=>validVec(f.v) && level(f)<=Math.max(0.12,noise*2.5) && (!i || f.t-tail[i-1].t<=160));
  }
  function landmarks(points,w,h) {
    if(!points || points.length<292 || !(w>0&&h>0))return null;
    const p=i=>[points[i].x*w,points[i].y*h];
    const [le,re]=[p(33),p(263)],dx=re[0]-le[0],dy=re[1]-le[1],s=Math.hypot(dx,dy);
    if(s<28) return null;
    const ex=dx/s,ey=dy/s,proj=(a,b,axis)=>{const u=p(a),v=p(b);return Math.abs(axis===0?(u[0]-v[0])*ex+(u[1]-v[1])*ey:-(u[0]-v[0])*ey+(u[1]-v[1])*ex)/s;};
    const nose=p(1),mx=(le[0]+re[0])/2,my=(le[1]+re[1])/2;
    const corners=[61,291,13,14,152];
    if(Math.abs((nose[0]-mx)*ex+(nose[1]-my)*ey)/s>0.34 || corners.some(i=>points[i].x<0.015||points[i].x>0.985||points[i].y<0.015||points[i].y>0.985))return null;
    const width=proj(61,291,0);if(width<0.12) return null;
    return [proj(13,14,1),width,proj(0,17,1)/width,proj(1,152,1)];
  }
  // A guided crop measures contrast in a fixed mouth box, without assuming a skin colour.
  function patch(rgba,w,h) {
    const hist=new Uint32Array(256),gray=new Uint8Array(w*h);
    for(let i=0;i<gray.length;i++){
      const g=Math.round(0.2126*rgba[i*4]+0.7152*rgba[i*4+1]+0.0722*rgba[i*4+2]);gray[i]=g;hist[g]++;
    }
    function quantile(f){let s=0;for(let n=0;n<256;n++){s+=hist[n];if(s>=gray.length*f)return n;}return 255;}
    const lo=quantile(0.06),hi=quantile(0.80);
    if(hi-lo<22||hi<38||lo>225) return null;
    const threshold=lo+0.42*(hi-lo);let mass=0,sx=0,sy=0,sxx=0,syy=0;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const u=(x+0.5)/w,v=(y+0.5)/h;
      const centre=Math.max(0,1-0.52*((u-0.5)*2)**2-0.52*((v-0.5)*2)**2);
      const a=Math.max(0,threshold-gray[y*w+x])/(hi-lo)*centre;
      mass+=a;sx+=a*u;sy+=a*v;sxx+=a*u*u;syy+=a*v*v;
    }
    if(mass<1)return null;
    const cx=sx/mass,cy=sy/mass;
    return [Math.sqrt(Math.max(0,syy/mass-cy*cy))*3.5, Math.sqrt(Math.max(0,sxx/mass-cx*cx))*3.5,mass/(w*h),cy];
  }
  const validTrace=(t,m)=>t&&t.mode===m&&Number.isFinite(t.ms)&&t.ms>0&&t.seq?.length===SIZE&&t.seq.every(validVec);
  return {SIZE,MIN_TAKES,MIN_GAP,modes,prepare,align,modelFrom,classify,quickEndpoint,landmarks,patch,validTrace,median,clamp};
})();
if(typeof module!=="undefined" && module.exports)module.exports=SpeechMatch;

