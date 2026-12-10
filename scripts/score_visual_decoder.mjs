import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {decodeCTC} from "../public/sentence-signal.js";
import {decodeVisualWindow} from "../public/visual-decode.js";
import {readConversationCorpus} from "../public/conversation-corpus.js";
import {finalCaptionDisposition} from "../public/live-final-review.js";

const folder=path.resolve(process.argv[2]||".rentak/eval/lrs3");
const json=async file=>JSON.parse(await readFile(file,"utf8"));
const manifest=await json(path.join(folder,"manifest.json")), scores=await json(path.join(folder,"scores.json"));
const tokens=await json(".rentak/native/tokens.json");
const corpus=readConversationCorpus(await json("public/models/conversation-tm1-v1.json"));
const words=text=>text.normalize("NFKC").toLowerCase().replace(/[’‘]/g,"'").replace(/[^a-z0-9'\s]/g," ").trim().split(/\s+/).filter(Boolean);
function edits(reference,output){
  let last=Array.from({length:output.length+1},(_,i)=>i);
  for(const [i,word] of reference.entries()){
    const row=[i+1];
    for(const [j,other] of output.entries()){
      row.push(Math.min(last[j+1]+1,row[j]+1,last[j]+Number(word!==other)));
    }
    last=row;
  }
  return last.at(-1);
}
const rows=[];
for(const [i,clip] of manifest.clips.entries()){
  const entry=scores.clips.find(e=>e.id===clip.id);
  const bytes=await readFile(path.join(folder,entry.file));
  const values=new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4), dims=[clip.frames,tokens.length];
  const reference=words(clip.reference);
  const start=performance.now(), greedy=decodeCTC(values,dims,tokens), greedyEnd=performance.now();
  const selected=await decodeVisualWindow(values,dims,tokens,{rerank:true,corpus}), end=performance.now();
  if(selected.rawText!==greedy.text)throw Error("Raw audit mismatch for "+clip.id);
  const speakerView=finalCaptionDisposition({...selected,selectionReview:selected.selection.needsReview});
  const continuous=selected.continuousCandidate?.text??speakerView.text;
  const top=selected.hypotheses[0];
  const errors=text=>edits(reference,words(text));
  rows.push({index:i,id:clip.id,frames:clip.frames,referenceWords:reference.length,
    greedyErrors:errors(greedy.text),selectedErrors:errors(selected.text),topVisualErrors:errors(top.text),
    oracleErrors:Math.min(...selected.hypotheses.map(h=>errors(h.text))),
    privateErrors:errors(speakerView.text),continuousErrors:errors(continuous),privateChanged:speakerView.text!==greedy.text,
    eligible:speakerView.releaseText!==null,changed:selected.text!==greedy.text,status:selected.selection.status,
    inferenceMs:entry.inferenceMs,greedyMs:greedyEnd-start,selectedMs:end-greedyEnd});
}
const sum=(group,key)=>group.reduce((t,r)=>t+r[key],0);
function describe(group){
  const referenceWords=sum(group,"referenceWords");
  const wer=key=>referenceWords?+(100*sum(group,key)/referenceWords).toFixed(2):null;
  return {clips:group.length,referenceWords,greedyErrors:sum(group,"greedyErrors"),selectedErrors:sum(group,"selectedErrors"),
    greedyWerPct:wer("greedyErrors"),selectedWerPct:wer("selectedErrors"),
    privateErrors:sum(group,"privateErrors"),privateWerPct:wer("privateErrors"),
    continuousErrors:sum(group,"continuousErrors"),continuousWerPct:wer("continuousErrors"),topVisualWerPct:wer("topVisualErrors"),
    nBestOracleWerPct:wer("oracleErrors")};
}
function percentiles(key){
  const values=rows.map(r=>r[key]).sort((a,b)=>a-b);
  const nearest=q=>+values[Math.ceil(values.length*q)-1].toFixed(2);
  return {p50:nearest(.5),p95:nearest(.95)};
}
const result={dataset:manifest.dataset,datasetRevision:manifest.revision,selection:manifest.selection,modality:manifest.modality,
  scoring:"case-insensitive word edit distance; apostrophes and digits retained; punctuation becomes a space; micro-average",
  modelSha256:scores.modelSha256,runtime:scores.runtime,provider:scores.provider,intraOpThreads:scores.intraOpThreads,
  loadMs:scores.loadMs,all:describe(rows),accepted:describe(rows.filter(r=>r.eligible)),
  held:describe(rows.filter(r=>!r.eligible)),changed:rows.filter(r=>r.changed).length,
  privateWordingChanges:rows.filter(r=>r.privateChanged).length,
  decoderCoveragePct:+(100*rows.filter(r=>r.status!=="review").length/rows.length).toFixed(2),
  milliseconds:{inference:percentiles("inferenceMs"),greedyDecode:percentiles("greedyMs"),selectedDecode:percentiles("selectedMs")},
  timingScope:"One full-clip inference per clip. Both decoders use identical cached grids; selection includes greedy, beam, exact scoring and local corpus scoring. No camera, scheduling or TTS latency."};
await writeFile(path.join(folder,"decoder-comparison.json"),JSON.stringify({...result,rows},null,2));
console.log(JSON.stringify(result,null,2));
