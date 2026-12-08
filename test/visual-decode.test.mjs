import test from "node:test";
import assert from "node:assert/strict";
import {alignmentLogScore} from "../public/live-ctc.js";
import {selectVisualReading,decodeVisualWindow} from "../public/visual-decode.js";
import {readConversationCorpus} from "../public/conversation-corpus.js";
import {VOCAB} from "../public/sentence-signal.js";
import {finalCaptionDisposition} from "../public/live-final-review.js";

const h=(text, visualLogScore)=>({text,visualLogScore,
  words:text.split(" ").filter(Boolean).map((text,i)=>({text,start:i/5,end:i/5+.04,score:.8}))});
const corpus=readConversationCorpus({format:1,one:{take:[100,{the:83,a:10}]},two:{}});
test("exact CTC score sums valid alignments, including blanks between repeated tokens",()=>{
  // Enumerate every three-frame toy path. ID 0 and the last ID are separators.
  const rows=[[.1,.6,.2,.1],[.4,.3,.2,.1],[.1,.5,.3,.1]];
  const log=Float64Array.from(rows.flat(),Math.log), masses=new Map();
  for(let a=0;a<4;a++)for(let b=0;b<4;b++)for(let c=0;c<4;c++){
    const path=[a,b,c], ids=path.filter((x,i)=>x!==0&&x!==3&&(!i||path[i-1]!==x));
    const k=ids.join(",");masses.set(k,(masses.get(k)||0)+rows[0][a]*rows[1][b]*rows[2][c]);
  }
  for(const [key,mass] of masses){
    const ids=key?key.split(",").map(Number):[];
    assert.ok(Math.abs(Math.exp(alignmentLogScore(log,4,ids))-mass)<1e-9,key);
  }
});
test("bounded observed language evidence can choose a visual runner up and preserve the independent greedy reading",()=>{
  const raw=h("TAKE A SEAT",-1), alternate=h("TAKE THE SEAT",-1.2);
  const selected=selectVisualReading(raw,[raw,alternate],corpus);
  assert.equal(selected.text,alternate.text);
  assert.equal(selected.selection.status,"selected");
  assert.equal(selected.rawText,raw.text);
  assert.deepEqual(selected.words.map(w=>w.rawText),["TAKE","A","SEAT"]);
  assert.equal(selectVisualReading(raw,[raw,alternate],null).selection.status,"review");
  assert.equal(selectVisualReading(raw,[raw,{...alternate,visualLogScore:-5}],corpus).text,raw.text);
});
test("content, names, negation, quantities, pronouns, length changes and ties stay available for review",()=>{
  for(const [from,to] of [["CALL LEA","CALL LEE"],["I CAN","I CAN'T"],["TAKE ONE","TAKE NINE"],
    ["FOR ME","FOR HIM"],["I AGREE","I DISAGREE"],["I GO","I WILL GO"]]){
    const raw=h(from,-2), other=h(to,-.1), result=selectVisualReading(raw,[raw,other],corpus);
    assert.equal(result.text,from);assert.equal(result.selection.needsReview,true);
    assert.equal(result.hypotheses[1].text,to);
    const caption=finalCaptionDisposition({...result,selectionReview:result.selection.needsReview});
    assert.equal(caption.text,to);assert.equal(caption.raw,from);
    assert.equal(caption.releaseText,null);assert.ok(caption.alternatives.includes(from));
  }
  const raw=h("TAKE A",-1);
  assert.equal(selectVisualReading(raw,[raw,h("TAKE THE",-1.1)],null).selection.needsReview,true);
  assert.equal(selectVisualReading(raw,[h("TAKE THE",-1.1)],null).selection.needsReview,true);
});
test("a private suggestion independently blocks release even if its review flag is lost in transport",()=>{
  const raw=h("CALL ANN",-1), reviewCandidate=h("CALL DAN",-.3);
  assert.equal(finalCaptionDisposition({...raw,reviewCandidate}).releaseText,null);
  const confirmed=finalCaptionDisposition(raw);
  assert.equal(confirmed.releaseText,"CALL ANN");
  assert.deepEqual(confirmed.alternatives,[]);
});
test("normal Live decoder selects using real CTC alignment mass with synthetic three-frame input",async()=>{
  const tokens=Array(VOCAB).fill("<unk>");tokens[1]="▁A";tokens[2]="▁THE";
  // Greedy path is THE, but blanks can align A across either frame.
  const rows=[[.41,.40,.19],[.25,.35,.40]];
  const values=new Float32Array(rows.length*VOCAB).fill(-100);
  rows.forEach((row,i)=>row.forEach((p,j)=>{values[i*VOCAB+j]=Math.log(p);}));
  const raw=await decodeVisualWindow(values,[2,VOCAB],tokens);
  const selected=await decodeVisualWindow(values,[2,VOCAB],tokens,{rerank:true,corpus:null});
  assert.equal(raw.text,"THE");
  assert.equal(selected.rawText,raw.text);
  assert.ok(selected.hypotheses.every(p=>Number.isFinite(p.visualLogScore)));
  assert.equal(selected.hypotheses[0].text,"A");
  assert.equal(selected.selection.status,"selected");
  assert.equal(selected.text,"A");
});
