import {mouthEvidence} from "../../public/live-mouth.js";

export function syntheticMouthFrames(phase=0){
  let previous=null;
  return Array.from({length:56},(_,i)=>{
    const time=i/25;
    const cut=new Uint8Array(88*88);
    // Moving dark ellipse on a textured background with small differences
    // between independent trials.
    const cx=44+5*Math.sin(5*time+phase),height=10+5*Math.cos(9*time+phase);
    for(let y=0;y<88;y++)for(let x=0;x<88;x++){
      const oval=((x-cx)/22)**2+((y-44)/height)**2;
      cut[y*88+x]=155+12*Math.cos(x/4)-90*Math.exp(-oval*2);
    }
    const evidence=mouthEvidence(cut,previous);
    previous=cut;
    return {t:time,cut,...evidence};
  });
}
