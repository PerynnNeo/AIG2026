import test from "node:test";
import assert from "node:assert/strict";
import {decodeAlternatives} from "../public/live-ctc.js";
import {makePredictor, predictNext, previewWords, proposal, savedEnglishPhrases} from "../public/live-prediction.js";
import {createPredictivePlayback} from "../public/live-predictive-playback.js";
import {finalNeedsReview,ownedReview,reviewFinalAlternatives} from "../public/live-final-review.js";

test("CTC alternatives sum equivalent alignments and preserve repetitions separated by blanks", () => {
  const tokens = ["<blank>", "▁AS", "▁AT", "<eos>"];
  const rows = [[.15,.66,.19,0],[.6,.3,.1,0],[.13,.7,.17,0]];
  const exact = new Map();
  for (let a=0; a<3; a++) for (let b=0; b<3; b++) for (let c=0; c<3; c++) {
    const path=[a,b,c];
    const text=path.filter((id,i)=>id && id!==path[i-1]).map(id=>tokens[id].slice(1)).join(" ");
    exact.set(text,(exact.get(text)||0)+rows[0][a]*rows[1][b]*rows[2][c]);
  }
  const actual=decodeAlternatives(Float64Array.from(rows.flat(), Math.log),tokens,{width:50,symbols:2});
  assert.equal(actual.length,exact.size);
  for (const row of actual) assert.ok(Math.abs(Math.exp(row.visualLogScore)-exact.get(row.text))<1e-10);
  const repeated=actual.find(row=>row.text==="AS AS");
  assert.deepEqual(repeated.words.map(w=>w.start),[0,.08]);
  assert.ok(actual.some(row=>row.text==="AT"));
});

function reading(text,end=2,extra={}) {
  const words=text?text.split(" ").map(text=>({text,score:.9})):[];
  return {words,end,windowStart:0,phraseId:"turn1",captureWall:end*1000,ageMs:100,coverage:1,
    fps:25,moving:true,motionFresh:true,hypotheses:[{words,visualLogScore:-1}],...extra};
}
test("next-word model retains stopping and competing continuations and can abstain",()=>{
  assert.equal(predictNext(["as","soon"]).release,"as");
  const divergent=predictNext(["you","pass"]);
  assert.deepEqual(new Set(divergent.ranked.map(o=>o.word)),new Set(["me","that","<end>"]));
  assert.equal(divergent.release,null);
  assert.equal(predictNext(["unknown","words"]).release,null);
  assert.equal(makePredictor(["speak with Anne","speak with Anne","speak with Anne","speak with Anne"])(["speak","with"]).release,null);
});

test("fresh compatible visual readings may release one unobserved word only in predictive mode",()=>{
  const prior=reading("AS SOON",1.3),now=reading("AS SOON",2.3);
  assert.deepEqual(proposal(now,prior,"predictive").words,["as","soon","as"]);
  assert.deepEqual(proposal(now,prior,"incremental").words,["as","soon"]);
  assert.deepEqual(proposal(now,prior,"final").words,[]);
  const alternative=reading("AS MUCH",2.3).hypotheses[0];
  assert.deepEqual(proposal({...now,hypotheses:[...now.hypotheses,alternative]},prior,"predictive").words,["as"]);
  for (const change of [{moving:false},{fps:12},{coverage:.4},{ageMs:2400},{windowStart:.4}])
    assert.deepEqual(proposal({...now,...change},prior,"predictive").words,[]);
  assert.deepEqual(proposal({...now,motionFresh:false},prior,"predictive").words,["as","soon"]);
});
test("general conversational contexts forecast without relying on the example sentence",()=>{
  for (const text of ["I AM READY","WE ARE GOING","PLEASE FEEL FREE","I AM ABLE"]) {
    const result=proposal(reading(text,2.4),reading(text,1.2),"predictive");
    assert.equal(result.observed,text.split(" ").length);
    assert.equal(result.words.at(-1),"to");
  }
  assert.deepEqual(predictNext(["unfamiliar","going"]).ranked[0].word,"to");
  assert.equal(predictNext(["unfamiliar","going"]).release,null);
});
test("English phrasebook bias is deduplicated, bounded, and cannot alone license playback",()=>{
  const personal=savedEnglishPhrases({phrases:[
    {lang:"zh-SG",message:"exclude this entry"},
    {lang:"en-SG",message:"My little robot sings"},{lang:"en",message:"MY LITTLE ROBOT SINGS"},
    {lang:"en-SG",message:"My little sister dances"}
  ]});
  assert.deepEqual(personal,["my little robot sings","my little sister dances"]);
  const own=makePredictor(undefined,personal)(["my","little"]);
  assert.equal(own.release,null);
  assert.equal(own.ranked.reduce((sum,r)=>sum+r.rank-r.count,0),1);
  assert.deepEqual(own.ranked.map(r=>r.word),["robot","sister"]);
  assert.equal(predictNext(["my","little"]).ranked.length,0);
});

test("unresolved noun, names, numbers, negations and references hold at the active edge",()=>{
  for(const word of ["MUM","THURSDAY","SIX","CAN","CAN'T","SALT","THAT"]) {
    const now=reading("AS "+word,2.2),before=reading("AS "+word,1.2);
    assert.deepEqual(proposal(now,before,"predictive").words,["as"]);
  }
});
test("a protected opening waits for its own stable continuation before any speech starts",()=>{
  const previous=reading("YOU SHOULD GO",.8),next=reading("YOU NOT ONLY",1.1);
  assert.deepEqual(proposal(next,previous,"incremental").words,[]);
  const ready=reading("YOU ARE READY",1.4);
  assert.deepEqual(proposal(ready,reading("YOU ARE READY",1.1),"incremental").words,["you","are","ready"]);
});

test("private previews trim a contested suffix and never borrow evidence from the previous turn",()=>{
  const r=reading("I KNOW",1.2),alt=reading("HELLO",1.2);
  r.hypotheses=[...r.hypotheses,alt.hypotheses[0]];
  assert.deepEqual(previewWords(r,null),[]);
  assert.deepEqual(previewWords(r,{...r,phraseId:"earlier",end:.95}),[]);
  assert.deepEqual(previewWords(r,{...r,end:.95,words:[r.words[0]]}),[r.words[0]]);
  assert.deepEqual(previewWords({...r,hypotheses:[r.hypotheses[0]]},null),r.words);
});

function fixture() {
  const jobs=new Map(), heard=[], events=[];
  let time=0, enabled=true, controller;
  const output={
    getState:()=>({enabled,playingId:null}),
    enqueue(id,text,meta){jobs.set(id,{id,text,meta});return true;},
    cancel(id){jobs.delete(id);}
  };
  controller=createPredictivePlayback({output,clock:()=>time,onStart:e=>heard.push(e.text),onDecision:e=>events.push(e)});
  const first=()=>controller.draft(reading("AS SOON",1.3),"predictive");
  const second=()=>controller.draft(reading("AS SOON",2.3),"predictive");
  const start=text=>{
    const job=[...jobs.values()].find(j=>j.text===text);
    assert.ok(job, "queued "+text);assert.ok(job.meta.valid());
    assert.ok(controller.start(job.id));jobs.delete(job.id);
    return job;
  };
  const final=(text,held=false)=>controller.final({...reading(text,3.2),continues:false,endedAt:3000},held,"predictive");
  return {controller,output,jobs,heard,events,first,second,start,final,tick(t){time=t;},enable(value){enabled=value;}};
}
test("fast revisits require four frames of consistent wording before early speech",()=>{
  const h=fixture(),read=(words,end)=>h.controller.draft(reading(words,end),"incremental");
  read("AS SOON",1);
  assert.deepEqual(read("AS SOON",1.10).words,[]);
  assert.deepEqual(read("AS SOON",1.22).words,["as","soon"]);
  read("IS SOON",1.32);
  assert.deepEqual(read("AS SOON",1.42).words,[]);
  assert.deepEqual(read("AS SOON",1.54).words,[]);
  assert.deepEqual(read("AS SOON",1.66).words,["as","soon"]);
});
test("overlapping drafts reserve once and final releases only the unsounded remainder",()=>{
  const h=fixture();h.first();h.second();
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["as soon","as"]);
  h.second();
  assert.equal(h.events.length,2);
  h.start("as soon");h.start("as");
  const result=h.final("AS SOON AS POSSIBLE");
  assert.equal(result.repair,false);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["possible"]);
  h.start("possible");assert.deepEqual(h.heard,["as soon","as soon as","as soon as possible"]);
  assert.equal(h.controller.draft(reading("AS SOON",3.5),"predictive"),null);
});
test("a revision cancels an unheard forecast; an already spoken contradiction requests repair",()=>{
  const h=fixture();h.first();h.second();h.start("as soon");
  const forecast=[...h.jobs.values()][0];
  h.final("AS SOON TODAY");
  assert.equal(forecast.meta.valid(),false);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["today"]);
  const other=fixture();other.first();other.second();other.start("as soon");other.start("as");
  assert.equal(other.final("AS SOON TODAY").repair,true);
  assert.equal(other.jobs.size,0);
});
test("switching from finished phrases to stable words includes every unheard continuation once",()=>{
  const h=fixture();
  const part={...reading("HELLO MY",1.4),continues:true,endedAt:1000};
  assert.equal(h.controller.final(part,false,"final").owns,false);
  assert.equal(h.jobs.size,0);
  const tail={...reading("NAME IS",3.6),continues:false,endedAt:3000};
  h.controller.final(tail,false,"incremental");
  h.start("hello my name is");
  assert.deepEqual(h.heard,["hello my name is"]);assert.equal(h.jobs.size,0);
});
test("tracking loss, expiry, a blocked final and output cancellation revoke speculative playback",()=>{
  for(const act of [h=>h.controller.limitMovement(false), h=>{h.tick(2000);h.controller.limitMovement(true);},
    h=>h.final("AS SOON",true),h=>h.controller.pause()]) {
    const h=fixture();h.first();h.second();const forecast=[...h.jobs.values()][1];act(h);
    assert.equal(forecast.meta.valid(),false);
  }
  const h=fixture();h.first();h.second();const old=[...h.jobs.values()][0];h.jobs.clear();
  h.controller.syncOutput({pendingIds:[],playingId:null,generatingId:null});
  assert.equal(old.meta.valid(),false);
  h.final("AS SOON AS");assert.deepEqual([...h.jobs.values()].map(j=>j.text),["as soon as"]);
});
test("a forecast independently observed before its audio starts is reclassified for diagnostics",()=>{
  const h=fixture();h.first();h.second();h.start("as soon");
  const pending=[...h.jobs.values()][0];assert.equal(pending.meta.releaseKind,"forecast");
  h.final("AS SOON AS");assert.equal(pending.meta.releaseKind,"final");h.tick(3000);assert.ok(pending.meta.valid());
});
test("expiry at provider playback time abstains and the next final can resume",()=>{
  const h=fixture();h.first();h.second();h.start("as soon");
  const expired=[...h.jobs.values()][0];h.tick(1600);
  assert.equal(expired.meta.valid(),false);
  h.controller.failed(expired.id);
  assert.equal(h.final("AS SOON TODAY").repair,false);
  h.start("today");assert.equal(h.heard.at(-1),"as soon today");
});
test("replay decisions through a truncation are identical across different future continuations",()=>{
  function replay(end) {
    const h=fixture();const snapshots=[];
    for (const [i,text] of ["AS SOON","AS SOON",end].entries()) {
      h.controller.draft(reading(text,1.2+i),"predictive");
      snapshots.push([...h.jobs.values()].map(j=>[j.text,j.meta.releaseKind]));
    }
    return snapshots;
  }
  assert.deepEqual(replay("AS SOON AS").slice(0,2),replay("AS SOON TODAY").slice(0,2));
});

function timedWords(words,start=0) {
  return words.map((text,i)=>({text,start:start+i*.25,end:start+i*.25+.10,score:.999}));
}
test("near-tied final names and negation require confirmation despite high individual emission peaks",()=>{
  for(const [raw,rival] of [["MUM","DAD"],["CAN","CAN'T"]]) {
    const words=timedWords(["I","SAID",raw]);
    const review=reviewFinalAlternatives(words,[
      {words,visualLogScore:-3},{words:timedWords(["I","SAID",rival]),visualLogScore:-3.01}
    ],0,2);
    assert.equal(finalNeedsReview("predictive",review),true);
    assert.equal(finalNeedsReview("incremental",review),true);
    assert.equal(finalNeedsReview("final",review),false);
    assert.deepEqual(review.conflicts.map(v=>[v.raw,v.alternative]),[[raw,rival]]);
    const playback=fixture();
    playback.final("I SAID "+raw,finalNeedsReview("predictive",review));
    assert.equal(playback.jobs.size,0);
  }
});
test("final review assigns insertions and substitutions to their owned overlap segment",()=>{
  const raw=timedWords(["WE","CAN","GO"],4);
  const rival=[...raw.slice(0,2),{text:"NOT",start:4.38,end:4.41},...raw.slice(2)];
  const review=reviewFinalAlternatives(raw,[{words:raw,visualLogScore:-1},{words:rival,visualLogScore:-1.1},
    {words:timedWords(["I","WILL","GO"],4),visualLogScore:-15}],4,5);
  assert.equal(ownedReview(review,4,4.37).conflicts.length,0);
  assert.deepEqual(ownedReview(review,4.37,5).conflicts.map(v=>v.alternative),["NOT"]);
  assert.equal(finalNeedsReview("incremental",reviewFinalAlternatives(raw,[],4,5)),true);
  assert.equal(finalNeedsReview("incremental",reviewFinalAlternatives(raw,[{words:raw,visualLogScore:-1}],4,5)),false);
});
test("reservations and starts identify the exact accepted reading revision",()=>{
  const h=fixture();h.first();h.controller.draft({...reading("AS SOON",2.3),revision:17},"predictive");
  const job=[...h.jobs.values()][1], reservation=h.events.at(-1);
  assert.equal(job.meta.revision,17);assert.equal(reservation.revision,17);
  assert.equal(job.id,reservation.jobId);assert.equal(job.meta.jobId,job.id);
});
