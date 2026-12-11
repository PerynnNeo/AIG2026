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
test("a Predictive revision cancels an unheard forecast and corrects a spoken contradiction once",()=>{
  const h=fixture();h.first();h.second();h.start("as soon");
  const forecast=[...h.jobs.values()][0];
  h.final("AS SOON TODAY");
  assert.equal(forecast.meta.valid(),false);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["today"]);
  const other=fixture();other.first();other.second();other.start("as soon");other.start("as");
  assert.equal(other.final("AS SOON TODAY").repair,false);
  assert.equal(other.start("Correction, today").meta.releaseKind,"correction");
  assert.equal(other.heard.at(-1),"as soon today");
  other.final("AS SOON TODAY");
  assert.equal(other.jobs.size,0);
});

test("Predictive keeps draft proposals private when evidence is provisional and delivers the accepted final wording",()=>{
  const h=fixture(), prepared=[];
  h.output.prepareCandidate=text=>prepared.push(text);
  h.controller.draft(reading("AS SOON",1,{evidenceOnly:true}),"predictive");
  h.controller.draft(reading("AS SOON",1.4,{evidenceOnly:true}),"predictive");
  assert.equal(h.jobs.size,0);
  assert.deepEqual(prepared,[]);
  h.controller.draft(reading("AS SOON",1.7),"predictive");
  assert.equal(prepared.at(-1),"as");
  h.start("as soon");h.start("as");
  const final={...reading("AS SOON AS",2),releaseText:"As soon."};
  assert.equal(h.controller.final(final,false,"predictive").owns,true);
  h.start("Correction, omit the last word.");
  assert.equal(h.heard.at(-1),"As soon.");
});

test("a failed Predictive draft preserves earlier audible words and a failed playing suffix is corrected",()=>{
  for(const audible of [false,true]){
    const h=fixture();h.first();h.second();
    const prefix=h.start("as soon");
    const forecast=audible?h.start("as"):[...h.jobs.values()][0];
    h.output.getState=()=>({enabled:true,playingId:audible?null:prefix.id});
    h.controller.failed(forecast.id);
    assert.ok(prefix.meta.valid());
    const final={...reading("AS SOON AS",3),releaseText:"As soon as possible."};
    assert.equal(h.controller.final(final,false,"predictive").repair,false);
    h.start(audible?"Correction, as possible.":"as possible.");
    assert.equal(h.heard.at(-1),"As soon as possible.");
  }
});

test("switching automatic modes preserves the heard prefix and seals the new mode's final once",()=>{
  for(const [from,to] of [["predictive","continuous"],["continuous","predictive"]]){
    const h=fixture();
    for(const end of [1,1.3])h.controller.draft(reading("as soon",end),from);
    h.start("as soon");
    h.controller.pauseOpen();
    assert.equal(h.jobs.size,0);
    const final={...reading("AS SOON AS",2),releaseText:"As soon as we can."};
    h.controller.final(final,false,to);
    h.start("as we can.");
    h.controller.final(final,false,from);
    assert.equal(h.jobs.size,0);
    assert.equal(h.heard.at(-1),"As soon as we can.");
  }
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
test("near-tied names and negation preserve review evidence while Predictive releases the final",()=>{
  for(const [raw,rival] of [["MUM","DAD"],["CAN","CAN'T"]]) {
    const words=timedWords(["I","SAID",raw]);
    const review=reviewFinalAlternatives(words,[
      {words,visualLogScore:-3},{words:timedWords(["I","SAID",rival]),visualLogScore:-3.01}
    ],0,2);
    assert.equal(finalNeedsReview("predictive",review),false);
    assert.equal(finalNeedsReview("incremental",review),true);
    assert.equal(finalNeedsReview("final",review),false);
    assert.deepEqual(review.conflicts.map(v=>[v.raw,v.alternative]),[[raw,rival]]);
    const playback=fixture();
    playback.final("I SAID "+raw,finalNeedsReview("predictive",review));
    playback.start(("I SAID "+raw).toLowerCase());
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

test("continuous speech uses a quiet endpoint to release a corroborated word before phrase close",()=>{
  const h=fixture();
  const first=reading("HELLO",0.35,{evidenceOnly:true});
  h.controller.draft(first,"continuous");
  assert.equal(h.jobs.size,0);
  const endpoint=reading("HELLO",0.8,{moving:false,motionFresh:false,endpoint:true});
  h.controller.draft(endpoint,"continuous");
  h.start("HELLO");
  h.controller.final({...reading("HELLO MY NAME",3),releaseText:"Hello, my name."},false,"continuous");
  h.start("my name.");
  assert.equal(h.heard.at(-1),"Hello, my name.");
});

function continuousPrefix(text="We are going", extra={}) {
  const h=fixture();
  h.controller.draft(reading(text,1),"continuous");
  const decision=h.controller.draft(reading(text,1.25,extra),"continuous");
  return {h,decision};
}
const releaseContinuous=(h,text)=>h.controller.final({...reading(text,2.5),releaseText:text},false,"continuous");

test("continuous speech waits at a competing continuation and keeps the mouthed name",()=>{
  const {h,decision}=continuousPrefix("Could you pass");
  assert.deepEqual(decision.words,["Could","you","pass"]);
  assert.equal(decision.suggestion.release,null);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Could you pass"]);
  h.start("Could you pass");
  releaseContinuous(h,"Could you pass that to Mum?");
  h.start("that to Mum?");
  assert.equal(h.heard.at(-1),"Could you pass that to Mum?");
});

test("continuous speech forecasts one function word only with fresh unambiguous moving evidence",()=>{
  const {h,decision}=continuousPrefix();
  assert.deepEqual(decision.words,["We","are","going","to"]);
  assert.equal(decision.observed,3);
  assert.deepEqual([...h.jobs.values()].map(j=>[j.text,j.meta.releaseKind]),[["We are going","observed"],["to","forecast"]]);
  for(const extra of [
    {endpoint:true,moving:false},
    {motionFresh:false},
    {coverage:.6},
    {hypotheses:[...reading("We are going").hypotheses,...reading("We are going home").hypotheses]}
  ]) {
    const blocked=continuousPrefix("We are going",extra);
    assert.ok([...blocked.h.jobs.values()].every(j=>j.meta.releaseKind!=="forecast"));
  }
});

test("an unheard continuous forecast expires, is revoked on stillness or replaced when the final differs",()=>{
  for(const stop of [h=>h.controller.limitMovement(false),h=>{h.tick(1001);h.controller.limitMovement(true);}]) {
    const {h}=continuousPrefix();
    const speculative=[...h.jobs.values()][1];
    stop(h);
    assert.equal(speculative.meta.valid(),false);
    assert.deepEqual([...h.jobs.values()].map(j=>j.text),["We are going"]);
  }
  const {h}=continuousPrefix();
  h.start("We are going");
  const unsounded=[...h.jobs.values()][0];
  releaseContinuous(h,"We are going home.");
  assert.equal(unsounded.meta.valid(),false);
  h.start("home.");
  assert.deepEqual(h.heard,["We are going","We are going home."]);
});

test("a fresh draft cannot postpone the deadline of a waiting speculative utterance",()=>{
  const {h}=continuousPrefix();
  const forecast=[...h.jobs.values()][1];
  h.tick(800);
  h.controller.draft(reading("We are going",1.5),"continuous");
  h.tick(1001);
  assert.equal(forecast.meta.valid(),false);
  h.controller.limitMovement(true);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["We are going"]);
});

test("a matching final reclassifies a pending forecast and preserves the selected name",()=>{
  const {h}=continuousPrefix();
  h.start("We are going");
  const forecast=[...h.jobs.values()][0];
  releaseContinuous(h,"We are going to Marianne.");
  assert.equal(forecast.meta.releaseKind,"final");
  h.tick(2000);
  h.controller.limitMovement(false);
  assert.ok(forecast.meta.valid());
  assert.equal(h.start("to").id,forecast.id);
  h.start("Marianne.");
  assert.deepEqual(h.heard,["We are going","We are going to","We are going to Marianne."]);
});

test("continuous speech audibly corrects only a forecast that was heard and contradicted",()=>{
  for(const [final,tail] of [
    ["We are going home to Mum.","Correction, home to Mum."],
    ["We are going to Mum.","Mum."]
  ]){
    const {h}=continuousPrefix();
    h.start("We are going");h.start("to");
    assert.equal(releaseContinuous(h,final).repair,false);
    assert.deepEqual([...h.jobs.values()].map(j=>j.text),[tail]);
    h.start(tail);
    assert.equal(h.heard.at(-1),final);
  }
});

test("continuous speech cancels a queued misread and automatically repairs a started misread",()=>{
  for(const started of [false,true]){
    const h=fixture();
    for(const t of [1,1.25])h.controller.draft(reading("PASS TO DAD",t),"continuous");
    const early=[...h.jobs.values()][0];
    if(started)h.start("PASS TO DAD");
    // A disputed draft cannot generate an audible repair on its own.
    h.controller.draft(reading("PASS TO MUM",1.48),"continuous");
    if(started)assert.equal(h.jobs.size,0);
    else h.start("PASS TO");
    const final={...reading("PASS TO DAD",2.2),releaseText:"Pass to Mum tomorrow."};
    assert.equal(h.controller.final(final,false,"continuous").repair,false);
    if(!started)assert.equal(early.meta.valid(),false);
    const release=h.start(started?"Correction, Mum tomorrow.":"Mum tomorrow.");
    assert.equal(release.meta.releaseKind,started?"correction":"final");
    assert.equal(h.heard.at(-1),"Pass to Mum tomorrow.");
    h.controller.final(final,false,"continuous");
    assert.equal(h.jobs.size,0);
  }
});

test("continuous final can retract an extra audible word without replaying the prefix",()=>{
  const h=fixture();
  for(const t of [1,1.25])h.controller.draft(reading("I WANT TWO MORE",t),"continuous");
  h.start("I WANT TWO MORE");
  h.controller.final({...reading("I WANT TWO",2),releaseText:"I want two."},false,"continuous");
  h.start("Correction, omit the last word.");
  assert.equal(h.heard.at(-1),"I want two.");
});

test("continuous release respects real capture gaps and abstains on a blank without an enrolled match",()=>{
  const h=fixture();
  h.controller.draft(reading("HELLO",1,{coverage:0.4}),"continuous");
  h.controller.draft(reading("HELLO",1.3),"continuous");
  assert.equal(h.jobs.size,0);
  h.controller.draft(reading("HELLO",1.6),"continuous");
  const obsolete=[...h.jobs.values()][0];
  h.controller.final({...reading("",2),releaseText:""},false,"continuous");
  assert.equal(h.jobs.size,0);
  assert.equal(obsolete.meta.valid(),false);
  h.controller.final({...reading("",1,{phraseId:"match"}),releaseText:"Good morning!"},false,"continuous");
  h.start("Good morning!");
  h.controller.final({...reading("GUESS",1,{phraseId:"interrupted"}),releaseText:"Guess"},true,"continuous");
  assert.equal(h.jobs.size,0);
});

test("a committed phrase waiting on a full voice queue retries when a slot opens",async()=>{
  const h=fixture();
  let full=true;
  const accept=h.output.enqueue;
  h.output.getState=()=>({enabled:true,atCapacity:full,playingId:null,pendingIds:[...h.jobs.keys()]});
  h.output.enqueue=(id,text,meta)=>!full && accept(id,text,meta);
  h.controller.final({...reading("ONE",1),releaseText:"One."},false,"continuous");
  assert.equal(h.jobs.size,0);
  full=false;
  h.controller.syncOutput(h.output.getState());
  await Promise.resolve();
  h.start("One.");
  full=true;
  h.controller.final({...reading("TWO",1,{phraseId:"turn2"}),releaseText:"Two."},false,"continuous");
  h.controller.pause("turn2");
  full=false;
  h.controller.syncOutput(h.output.getState());
  await Promise.resolve();
  assert.equal(h.jobs.size,0);
});

const startupFinal=(h,id,awaitingVoice=true,mode="continuous")=>h.controller.final({
  ...reading(id,1,{phraseId:id}),releaseText:id,awaitingVoice
},false,mode);
const voiceState=(h,enabled)=>{
  h.enable(enabled);
  h.controller.syncOutput({enabled,atCapacity:false,playingId:null,pendingIds:[...h.jobs.keys()]});
};

test("automatic voice startup plays opted-in completed phrases in order before a new live phrase",async()=>{
  const h=fixture();
  voiceState(h,false);
  startupFinal(h,"Muted",false);
  startupFinal(h,"First");
  voiceState(h,false); // In-progress provider setup.
  startupFinal(h,"Second");
  assert.equal(h.jobs.size,0);
  voiceState(h,true);
  startupFinal(h,"Third"); // A phrase arrives before the ready notification's microtask runs.
  await Promise.resolve();
  h.controller.limitMovement(false);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["First","Second","Third"]);
  for(const text of ["First","Second","Third"])h.start(text);
});

test("Predictive seals finals through startup, queue pressure, capture gaps and mode changes",async()=>{
  const h=fixture();
  voiceState(h,false);
  startupFinal(h,"Muted",false,"predictive");
  startupFinal(h,"Waiting.",true,"predictive");
  h.controller.endPhrase("Waiting.");
  let atCapacity=true;
  h.output.getState=()=>({enabled:true,atCapacity,pendingIds:[...h.jobs.keys()],playingId:null});
  startupFinal(h,"Second.",true,"predictive");
  h.controller.endPhrase("Second.");
  h.controller.pauseOpen();
  assert.equal(h.jobs.size,0);
  atCapacity=false;
  h.controller.syncOutput(h.output.getState());
  startupFinal(h,"Third.");
  await Promise.resolve();
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Waiting.","Second.","Third."]);
});

test("slow startup retains four recent finals and expires before late speech can start",async()=>{
  const h=fixture();
  voiceState(h,false);
  for(const id of ["One","Two","Three","Four","Five"])startupFinal(h,id);
  voiceState(h,true);
  await Promise.resolve();
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Two","Three","Four","Five"]);
  h.tick(4001);
  assert.ok([...h.jobs.values()].every(job=>!job.meta.valid()));
  h.controller.limitMovement(true);
  assert.equal(h.jobs.size,0);
  voiceState(h,false);
  startupFinal(h,"Expired");
  h.tick(9000);
  voiceState(h,true);
  await Promise.resolve();
  assert.equal(h.jobs.size,0);
});

test("cancelling startup, muting or starting a new session discards pending speech",async()=>{
  for(const cancel of [h=>h.controller.pause("Pending"),h=>h.controller.pause(),h=>h.controller.reset()]){
    const h=fixture();
    voiceState(h,false);
    startupFinal(h,"Pending");
    voiceState(h,true);
    cancel(h);
    await Promise.resolve();
    assert.equal(h.jobs.size,0);
  }
});

test("a sustained provider backlog keeps only eight recent finals and traces the rest",async()=>{
  const h=fixture();
  let full=true;
  h.output.getState=()=>({enabled:true,atCapacity:full,pendingIds:[...h.jobs.keys()],playingId:null});
  for(let i=0;i<10;i++)startupFinal(h,"Phrase "+i);
  const skipped=()=>h.events.filter(e=>e.kind==="audio-skipped").map(e=>e.phraseId);
  assert.deepEqual(skipped(),["Phrase 0","Phrase 1"]);
  h.tick(8001);
  startupFinal(h,"Still current");
  full=false;
  h.controller.syncOutput(h.output.getState());
  await Promise.resolve();
  assert.equal(skipped().length,10);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Still current"]);
});

test("EOF keeps sealed voice reservations and releases a provisional-only turn",()=>{
  const h=fixture();
  h.controller.draft(reading("HELLO",1),"continuous");
  h.controller.draft(reading("HELLO",1.3),"continuous");
  assert.equal(h.jobs.size,1);
  h.controller.endPhrase("turn1");
  assert.equal(h.jobs.size,0);
  h.controller.final({...reading("NEW",2),releaseText:"New."},false,"continuous");
  h.controller.endPhrase("turn1");
  h.start("New.");
});

test("an unreadable tail drains the committed prefix without retracting unverified words",()=>{
  for(const alreadyPlayed of [true,false]){
    const h=fixture();
    h.controller.final({...reading("HELLO",1),continues:true,releaseText:"Hello"},false,"continuous");
    if(alreadyPlayed){
      h.start("Hello");
      for(const t of [2,2.3])h.controller.draft(reading("THERE",t),"continuous");
      h.start("THERE");
    }
    h.controller.final({...reading("",3),releaseText:"",partialEnd:true},false,"continuous");
    h.controller.endPhrase("turn1");
    if(alreadyPlayed)assert.equal(h.jobs.size,0);
    else h.start("Hello");
  }
});

function setDeviceQueue(h,playingId,provider="device") {
  h.output.getState=()=>({enabled:true,provider,playingId,pendingIds:[...h.jobs.keys()],queued:h.jobs.size});
}

test("device voice keeps the first word immediate and speaks queued words as one utterance",()=>{
  const h=fixture();
  const draft=(text,end)=>h.controller.draft(reading(text,end),"continuous");
  setDeviceQueue(h,null);
  draft("You",1);draft("You",1.25);
  const first=h.start("You");
  setDeviceQueue(h,first.id);
  draft("You can",1.5);draft("You can",1.75);
  const second=[...h.jobs.values()][0];
  draft("You can only",2);draft("You can only",2.25);
  assert.equal(second.meta.valid(),false);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["can only"]);
  releaseContinuous(h,"You can only send this to Mum.");
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["can only send this to Mum."]);
  h.start("can only send this to Mum.");
  assert.deepEqual(h.heard,["You","You can only send this to Mum."]);
});

test("device coalescing respects other turns, forecasts, provider choice and the active utterance",()=>{
  for(const boundary of ["other turn","forecast","provider","idle","in flight"]) {
    const h=fixture();
    const context=boundary==="forecast"?"We are going":"Could you pass";
    for(const t of [1,1.25])h.controller.draft(reading(context,t),"continuous");
    const old=[...h.jobs.values()];
    if(boundary==="other turn")startupFinal(h,"Excuse me");
    setDeviceQueue(h,boundary==="idle"?null:boundary==="in flight"?old[0].id:"speaking",boundary==="provider"?"cloud":"device");
    const tail=boundary==="forecast"?"to Mum.":"the salt?";
    releaseContinuous(h,context+" "+tail);
    const expected=boundary==="forecast"?[context,"to","Mum."]:
      boundary==="other turn"?[context,"Excuse me",tail]:[context,tail];
    assert.deepEqual([...h.jobs.values()].map(j=>j.text),expected);
    assert.ok(old.every(j=>j.meta.valid()));
  }
});

test("a capture gap retains sealed and deferred finals while clearing an open draft and its history",async()=>{
  const h=fixture();
  startupFinal(h,"Finished.");
  let full=true;
  h.output.getState=()=>({enabled:true,playingId:null,atCapacity:full,pendingIds:[...h.jobs.keys()]});
  startupFinal(h,"Also finished.");
  full=false;
  const draft=(text,end)=>h.controller.draft(reading(text,end),"continuous");
  draft("Hello",1);draft("Hello",1.25);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Finished.","Also finished.","Hello"]);
  // Keep one more final deferred until after the gap.
  full=true;
  startupFinal(h,"Held by provider.");
  h.controller.pauseOpen();
  full=false;
  h.controller.syncOutput(h.output.getState());
  await Promise.resolve();
  draft("Hello",1.5);
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Finished.","Also finished.","Held by provider."]);
  draft("Hello",1.75);
  h.start("Hello");
});

test("a capture gap also retains a committed segment of the current long turn",()=>{
  const h=fixture();
  setDeviceQueue(h,"speaking");
  h.controller.final({...reading("Over here",1),releaseText:"Over here",continues:true},false,"continuous");
  for(const t of [1.4,1.65])h.controller.draft(reading("Mum",t),"continuous");
  h.controller.pauseOpen();
  assert.deepEqual([...h.jobs.values()].map(j=>j.text),["Over here"]);
});

test("a phrase-specific tracking gap preserves playing and sealed speech and removes only its own draft",()=>{
  const h=fixture(), cancelled=[];
  let privateWord;
  const draft=(id,words)=>{
    for(const time of [1.4,1.65])h.controller.draft(reading(words,time,{phraseId:id}),"predictive");
  };
  h.output.prepareCandidate=word=>{privateWord=word;};
  h.output.clearCandidate=()=>{privateWord=undefined;};
  h.output.cancel=id=>{cancelled.push(id);h.jobs.delete(id);};
  const commit=(id,text,continues)=>h.controller.final({...reading(text,1,{phraseId:id}),releaseText:text,continues},false,"predictive");
  commit("a","Already speaking",true);
  const playing=h.start("Already speaking");
  h.output.getState=()=>({enabled:true,playingId:playing.id,pendingIds:[...h.jobs.keys()]});
  commit("a","a saved segment",true);
  draft("a","as soon");
  const provisional=[...h.jobs.values()].filter(job=>job.text==="as soon" || job.text==="as");
  assert.equal(provisional.length,2);
  draft("b","we are going");
  assert.equal(privateWord,"to");
  h.controller.pauseOpen("a");
  assert.equal(privateWord,"to");
  assert.ok(playing.meta.valid());
  assert.ok(!cancelled.includes(playing.id));
  assert.ok(provisional.every(job=>!job.meta.valid()));
  assert.deepEqual([...h.jobs.values()].map(job=>job.text),["a saved segment","we are going","to"]);
  commit("a","the rest.",false);
  h.start("a saved segment");
  h.start("the rest.");
  assert.equal(h.heard.at(-1),"Already speaking a saved segment the rest.");
  // Explicitly editing the playing phrase still interrupts it immediately.
  h.controller.pause("a");
  assert.ok(cancelled.includes(playing.id));
});
