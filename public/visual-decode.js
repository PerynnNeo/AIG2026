import {decodeCTC, FPS} from "./sentence-signal.js";
import {alignedTokenWords, decodeAlternatives} from "./live-ctc.js";
import {loadConversationCorpus} from "./conversation-corpus.js";

// A conservative initial policy for changing someone else's sentence. Numbers,
// names, content, pronouns, polarity and modal verbs require speaker review.
const editable = new Set("a an the of to for from in on at by with as is are am was were be been being has have had".split(" "));
const normal = text => text.normalize("NFKC").toLowerCase().replace(/[’‘]/g,"'").trim();
const clamp = (x, limit) => Math.max(-limit,Math.min(limit,x));
const visualRange=1.6, winnerMargin=0.25, riskMargin=0.35;

function compareReading(original, candidate, corpus) {
  const from=original.words.map(w=>normal(w.text)), to=candidate.words.map(w=>normal(w.text));
  if (from.length!==to.length || !to.length) return {safe:false,language:0};
  let changes=0, language=0;
  for (let i=0;i<from.length;i++) {
    if (from[i]===to[i]) continue;
    if (++changes>2 || !editable.has(from[i]) || !editable.has(to[i])) return {safe:false,language:0};
    const a=original.words[i], b=candidate.words[i];
    if (Math.abs((a.start+a.end-b.start-b.end)/2)>0.24) return {safe:false,language:0};
    // Only compare alternatives under an identical observed left context.
    const sameLeft=i>0 && from[i-1]===to[i-1];
    const sameTwo=sameLeft && i>1 && from[i-2]===to[i-2];
    const row=(sameTwo && corpus?.two.get(from.slice(i-2,i).join(" "))) ||
      (sameLeft && corpus?.one.get(from[i-1]));
    if (!row) continue;
    const sourceCount=row.counts.get(from[i]), targetCount=row.counts.get(to[i]);
    // Unpublished continuations can be pruned, so their missing mass is an
    // upper bound, not evidence that a spoken word is impossible.
    if (sourceCount===undefined && targetCount===undefined) continue;
    if (sourceCount===undefined && targetCount<=row.missing) continue;
    if (targetCount===undefined && sourceCount<=row.missing) continue;
    language+=clamp(0.35*Math.log(((targetCount??row.missing)+1)/((sourceCount??row.missing)+1)),0.65);
  }
  return {safe:true,language:clamp(language,1)};
}

export function selectVisualReading(raw, hypotheses, corpus) {
  const valid=hypotheses.filter(h=>Number.isFinite(h.visualLogScore) && typeof h.text==="string");
  const original=valid.find(h=>h.text===raw.text);
  const visualLeader=valid.reduce((best,h)=>!best||h.visualLogScore>best.visualLogScore?h:best,null);
  function kept(needsReview, reason) {
    const privateLeader=needsReview && original && visualLeader?.text && raw.text &&
      !visualLeader.text.includes("�") && visualLeader.visualLogScore>original.visualLogScore;
    return {...raw,rawText:raw.text,rawWords:raw.words,hypotheses,
      reviewCandidate:privateLeader?{text:visualLeader.text,words:visualLeader.words}:null,
      selection:{status:needsReview?"review":"greedy",needsReview,reason}};
  }
  if (!raw.text || !original) return kept(true,"unresolved visual reading");
  const bestVisual=Math.max(...valid.map(h=>h.visualLogScore));
  const ranked=valid.filter(h=>h.visualLogScore>=bestVisual-visualRange).map(h=>{
    const evidence=compareReading(raw,h,corpus);
    return {h,...evidence,total:h.visualLogScore+evidence.language};
  }).sort((a,b)=>b.total-a.total || Number(b.h===original)-Number(a.h===original));
  const winner=ranked[0], runner=ranked[1];
  if (!winner || ranked.some(r=>!r.safe && r.total>=winner.total-riskMargin)) {
    return kept(true,"competing wording needs confirmation");
  }
  if (runner && winner.total-runner.total<winnerMargin) return kept(true,"close visual readings");
  if (winner.h===original) return kept(false,"original visual reading");
  if (!winner.safe || winner.total-original.visualLogScore<winnerMargin) return kept(true,"small selection margin");
  const words=winner.h.words.map((w,i)=>normal(w.text)===normal(raw.words[i].text)
    ? {...raw.words[i],rawText:raw.words[i].text}
    : {...w,rawText:raw.words[i].text});
  return {...raw,text:winner.h.text,words,rawText:raw.text,rawWords:raw.words,hypotheses,
    selection:{status:"selected",needsReview:false,reason:"visually supported grammatical alternative",
      visualGain:winner.h.visualLogScore-original.visualLogScore,languageGain:winner.language}};
}

// Rerank only complete word sequences supported by the visual beam. Each
// context gives a small bonus to observed continuations; an unknown context
// contributes nothing. Cap the whole contextual advantage at two log units.
const contentWords = text => normal(text).match(/[a-z0-9']+/g) || [];
const protectedWords = words => words.filter(w => /^\d|n't$/.test(w) ||
  /^(no|not|never|cannot|none|zero|one|two|three|four|five|six|seven|eight|nine|ten)$/.test(w)).join(" ");

export function continuousVisualCandidate(raw, hypotheses, corpus) {
  if (!raw.text || !hypotheses[0]?.text) return null;
  const valid=hypotheses.filter(h=>h.text && !h.text.includes("�") && Number.isFinite(h.visualLogScore));
  if (!valid.length) return null;
  const leader=valid[0];
  function evidence(candidate) {
    const words=contentWords(candidate.text);
    // A length cost offsets repeated opportunities to accumulate context
    // bonuses simply by inserting another word.
    let context=-0.5*words.length;
    for (let i=1; i<words.length; i++) {
      const row=(i>1 && corpus?.two.get(words[i-2]+" "+words[i-1])) || corpus?.one.get(words[i-1]);
      const count=row?.counts.get(words[i]);
      if (count) context+=Math.min(2,Math.max(0,Math.log(50*count/row.total)));
    }
    return {context,protectedWords:protectedWords(words)};
  }
  let winner=leader;
  if (corpus) {
    const baseline=evidence(leader);
    let best=leader.visualLogScore;
    for (const candidate of valid.slice(1)) {
      if (candidate.visualLogScore+2<=best) continue;
      const next=evidence(candidate);
      if (next.protectedWords!==baseline.protectedWords) continue;
      const adjusted=candidate.visualLogScore+Math.min(2,next.context-baseline.context);
      if (adjusted>best) {best=adjusted;winner=candidate;}
    }
  }
  return {text:winner.text,words:winner.text===raw.text?raw.words:winner.words};
}

async function scoreFinalReading(raw, hypotheses, values, tokens, proposeReading) {
  const leader = hypotheses[0];
  if (!raw.text || !leader?.text) return null;
  const proposal = await proposeReading(hypotheses.map(({tokenIds,visualLogScore}) => ({tokenIds,visualLogScore})));
  if (!proposal) return null;
  const {tokenIds,frames} = proposal;
  const steps = values.length / tokens.length;
  if (!Array.isArray(tokenIds) || !tokenIds.length || tokenIds.length > steps || !Array.isArray(frames) ||
      frames.length !== tokenIds.length || !tokenIds.every(id => Number.isInteger(id) && id > 0 && id < tokens.length-1) ||
      !frames.every((v,i) => Number.isInteger(v) && v >= 0 && v < steps && (!i || v > frames[i-1]))) return null;
  const words = alignedTokenWords(tokenIds,frames,tokens,FPS,values);
  const text = words.map(w => w.text).join(" ");
  if (!text || text.includes("�") || protectedWords(contentWords(text)) !== protectedWords(contentWords(leader.text))) return null;
  const existing = hypotheses.find(h => h.text === text);
  return {text,words:text === raw.text ? raw.words : existing?.words ?? words};
}

export async function decodeVisualWindow(values,dims,tokens,{alternatives=false,rerank=false,corpus,proposeReading}={}) {
  const raw=decodeCTC(values,dims,tokens);
  if (!alternatives && !rerank) return raw;
  const hypotheses=decodeAlternatives(values,tokens,{width:proposeReading ? 16 : 8,exact:rerank,includeTokens:!!proposeReading});
  if (!rerank) return {...raw,hypotheses};
  const local=corpus===undefined ? await loadConversationCorpus().catch(()=>null) : corpus;
  const reading=selectVisualReading(raw,hypotheses,local);
  const trained = proposeReading && await scoreFinalReading(raw,hypotheses,values,tokens,proposeReading);
  if (proposeReading) for (const h of hypotheses) delete h.tokenIds;
  return {...reading,continuousCandidate:trained || continuousVisualCandidate(raw,hypotheses,local)};
}
