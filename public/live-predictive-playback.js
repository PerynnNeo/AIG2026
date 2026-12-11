import {normal, proposal} from "./live-prediction.js";

const key = word => normal(word).replace(/^[“"([{]+|[.,!?;:…“”")\]}]+$/gu,"");
const sameWord = (left,right) => key(left) === key(right);
const automaticMode = mode => mode === "continuous" || mode === "predictive";
const phraseWords = text => /[\p{L}\p{N}]/u.test(text) ? text.trim().split(/\s+/u) : [];
const STARTUP_WAIT_MS = 4000, STARTUP_QUEUE_LIMIT = 4;
// Keep at most one additional queue of finals while the provider's eight
// slots are busy. Captions are already released even if synthesis falls behind.
const CAPACITY_WAIT_MS = 8000, DEFERRED_QUEUE_LIMIT = 8;
function freshMovement(ev) {
  return (ev.moving || ev.endpoint) && ev.ageMs<=1600 && ev.coverage>=0.88 && ev.fps>=18;
}
function continuousDraft(ev, previous, predict) {
  const words=[];
  // An endpoint is a fresh decode of a short quiet tail. It can corroborate
  // an earlier visual reading while the speaker's transcript remains open.
  if (previous && !ev.evidenceOnly && freshMovement(ev)) {
    const hypotheses=(ev.hypotheses||[]).filter(h=>Number.isFinite(h.visualLogScore));
    const high=Math.max(-Infinity,...hypotheses.map(h=>h.visualLogScore));
    const rivals=hypotheses.filter(h=>h.visualLogScore>=high-Math.log(10));
    for (const [i,word] of ev.words.entries()) {
      if (!rivals.length || !/[\p{L}\p{N}]/u.test(word.text) || !(word.score>=0.45) ||
          !sameWord(previous.words[i]?.text,word.text) ||
          rivals.some(h=>!sameWord(h.words[i]?.text,word.text))) break;
      words.push(word.text);
    }
  }
  const observed=words.length;
  if(observed>=2 && observed===ev.words.length && ev.moving && ev.motionFresh && !ev.endpoint){
    // Preserve the speaker's visual wording. Only the extra function word is
    // taken from the language model, under the same gates as Predictive mode.
    const next=proposal(ev,previous,"predictive",predict);
    if(next.words.length>next.observed)words.push(next.words.at(-1));
    return {words,observed,suggestion:next.suggestion,
      reason:words.length>observed?"One-word forecast":"Consistent camera readings"};
  }
  return {words,observed,suggestion:{ranked:[],release:null},
    reason:observed?"Consistent camera readings":"Waiting for clearer movement"};
}

export function createPredictivePlayback({output, predict, clock = () => performance.now(), onStart = () => {}, onDecision = () => {}}) {
  const turns = new Map(), byJob = new Map();
  const deferredFinals = new Map();
  let retryScheduled=false;
  let draining=false;
  let candidatePhraseId;
  let sequence = 0;
  function clearCandidate(){
    candidatePhraseId=undefined;
    output.clearCandidate?.();
  }
  function get(id) {
    if (!turns.has(id)) turns.set(id, {id, base: [], legacyCount: 0, jobs: [], readings: [], repair: false, lastEnd: -1});
    return turns.get(id);
  }
  function discard(turn, job) {
    if (job.state !== "queued") return;
    job.state = "cancelled";
    byJob.delete(job.id);
    output.cancel(job.id);
  }
  function pending(turn) {return turn.jobs.filter(j => j.state === "queued");}
  function cancelTurn(turn) {
    for (const job of pending(turn)) discard(turn, job);
    clearCandidate();
  }
  function repair(turn) {
    cancelTurn(turn);
    const playing = output.getState().playingId;
    if (turn.jobs.some(j => j.id === playing)) output.cancel(playing);
    turn.repair = true;
  }
  function reserve(turn, at, words, kind, endedAt, activeUntil = Infinity, caption, text=words.join(" ")) {
    if (!text || !output.getState().enabled) return false;
    const id = "predict-" + (++sequence);
    const job = {id, at, words, caption, state:"queued", kind, forecast:kind==="forecast", activeUntil};
    const meta = {endedAt, releaseKind: kind, phraseId: turn.id,jobId:id,revision:turn.revision,
      valid: () => !turn.repair && (job.state === "started" || (job.state === "queued" && clock() <= job.activeUntil))};
    job.meta = meta;
    turn.jobs.push(job); byJob.set(id, {turn,job});
    if (!output.enqueue(id, text, meta)) {
      discard(turn, job);
      return false;
    }
    onDecision({kind:"reserved", phraseId:turn.id, jobId:id,revision:turn.revision,releaseKind:kind, wordCount:words.length});
    return true;
  }
  function skipDeferred(entry,reason){
    deferredFinals.delete(entry.turn.id);
    onDecision({kind:"audio-skipped",phraseId:entry.turn.id,revision:entry.turn.revision,reason});
  }
  function deferFinal(turn,seen,endedAt,startup,partial){
    const now=clock();
    for(const entry of deferredFinals.values())if(now>=entry.expires)skipDeferred(entry,"Voice wait expired");
    if(startup){
      const waiting=[...deferredFinals.values()].filter(entry=>entry.startup);
      if(waiting.length>=STARTUP_QUEUE_LIMIT)skipDeferred(waiting[0],"Voice startup buffer full");
    }
    if(deferredFinals.size>=DEFERRED_QUEUE_LIMIT)skipDeferred(deferredFinals.values().next().value,"Voice buffer full");
    deferredFinals.set(turn.id,{turn,seen,endedAt,startup,partial,expires:now+(startup?STARTUP_WAIT_MS:CAPACITY_WAIT_MS)});
  }
  function drainDeferred() {
    if(draining || !deferredFinals.size)return;
    draining=true;
    try{
      for(const [id,entry] of deferredFinals){
        const state=output.getState();
        if(clock()>=entry.expires){
          skipDeferred(entry,"Voice wait expired");
          continue;
        }
        if(!state.enabled || state.atCapacity)break;
        deferredFinals.delete(id);
        reconcileAutomatic(entry.turn,entry.seen,entry.seen,true,entry.endedAt,{
          expires:entry.startup?entry.expires:undefined,partial:entry.partial});
      }
    }finally{draining=false;}
  }
  function mergeDeviceTail(turn,cursor,expires,final) {
    const state=output.getState();
    // The installed voice cannot start its next utterance while one is
    // playing. Join its waiting words so it can pronounce them together.
    if(state.provider!=="device" || !state.playingId || !state.pendingIds?.length ||
        state.queued!==state.pendingIds.length)return cursor;
    for(const id of state.pendingIds.slice().reverse()){
      const entry=byJob.get(id);
      if(entry?.turn!==turn || id===state.generatingId || id===state.playingId)break;
      const job=entry.job;
      if(job.state!=="queued" || job.forecast || !["observed","final"].includes(job.kind) ||
          (!final && job.at<turn.base.length) ||
          job.activeUntil!==(expires??Infinity) || job.at+job.words.length!==cursor)break;
      cursor=job.at;
      discard(turn,job);
    }
    return cursor;
  }
  function reconcileAutomatic(turn, seen, eligible, final, endedAt,{expires,partial,observed=eligible.length,forecastUntil}={}) {
    // A new camera callback may run before the microtask from voice startup.
    // Dispatch earlier finished turns first, including when that fills the queue.
    if(output.getState().enabled)drainDeferred();
    const spoken=turn.spoken||turn.base.slice(0,turn.legacyCount);
    let common=0;
    while(common<Math.min(seen.length,spoken.length) && sameWord(seen[common],spoken[common]))common++;
    // A lost tail establishes nothing about extra words that already played.
    // If playback stopped mid-utterance, only its preceding words are known
    // to have played through. One sealed correction recovers that suffix.
    const interrupted=final && turn.interruptedAt!=null && turn.interruptedAt<seen.length;
    if(interrupted)common=Math.min(common,turn.interruptedAt);
    const changed=interrupted || common<Math.min(seen.length,spoken.length) || (final && !partial && spoken.length>seen.length);
    let cursor=spoken.length;
    if(changed){
      cancelTurn(turn);
      // Later drafts can still recover. Correct audible wording only once
      // we know the final sentence; someone hearing the suffix needs a cue.
      if(!final || !seen.length)return;
      cursor=common;
    }else{
      for(const job of pending(turn)){
        const end=job.at+job.words.length;
        if(job.at!==cursor || (job.kind!=="forecast" && end>observed) ||
            job.words.some((word,i)=>!sameWord(word,eligible[cursor+i]))){
          discard(turn,job);
        }else{
          if(job.kind==="forecast" && end<=observed){
            job.kind=final?"final":"observed";
            job.meta.releaseKind=job.kind;
            job.activeUntil=expires??Infinity;
            job.caption=eligible.slice(0,end);
          }
          cursor=end;
        }
      }
      if(cursor>=eligible.length)return;
    }
    if(!changed && cursor<observed)cursor=mergeDeviceTail(turn,cursor,expires,final);
    const tail=eligible.slice(cursor,observed);
    let audioText=tail.join(" ");
    if(changed){
      const extra=spoken.length-common;
      audioText=tail.length?"Correction, "+audioText:extra===1?"Correction, omit the last word.":
        "Correction, omit the last "+extra+" words.";
    }
    const kind=changed?"correction":final?"final":"observed";
    if(output.getState().atCapacity){
      if(final && output.getState().enabled)deferFinal(turn,seen,endedAt,false,partial);
      return;
    }
    if((tail.length || changed) &&
        !reserve(turn,cursor,tail,kind,endedAt,expires??Infinity,eligible.slice(0,observed),audioText))return;
    if(observed<eligible.length && !output.getState().atCapacity){
      reserve(turn,observed,[eligible[observed]],"forecast",endedAt,forecastUntil,eligible.slice());
    }
  }
  function reconcile(turn, visual, eligible, observed, sealed, endedAt, activeUntil) {
    const started = turn.jobs.filter(j => j.state === "started").flatMap(j => j.words);
    if (started.some((w,i) => {
      const position = turn.legacyCount + i;
      return (position < visual.length && visual[position] !== w) || (sealed && position >= visual.length);
    })) {
      repair(turn);
      return;
    }
    let cursor = turn.legacyCount + started.length;
    for (const job of pending(turn)) {
      const matches = job.at === cursor && job.words.every((w,i) => w === eligible[cursor+i]);
      if (!matches) {discard(turn, job); continue;}
      if (job.at + job.words.length <= observed) {
        job.activeUntil = Infinity;
        if (job.kind === "forecast") {
          job.kind = sealed ? "final" : "observed";
          job.meta.releaseKind = job.kind;
        }
      } else job.activeUntil = activeUntil;
      cursor += job.words.length;
    }
    if (turn.repair) return;
    const visibleEnd = Math.min(eligible.length, observed);
    if (cursor < visibleEnd) {
      if (!reserve(turn,cursor,eligible.slice(cursor,visibleEnd),sealed?"final":"observed",endedAt)) return;
      cursor = visibleEnd;
    }
    if (cursor < eligible.length) reserve(turn,cursor,[eligible[cursor]],"forecast",endedAt,activeUntil);
  }
  function draft(ev, mode) {
    const turn = get(ev.phraseId);
    if (turn.ended || turn.repair || turn.waitForFinal || ev.end <= turn.lastEnd) return null;
    turn.revision=ev.revision??(turn.revision||0)+1;
    turn.lastEnd = ev.end;
    if(mode==="manual"){turn.readings=[];return null;}
    // Compare evidence spanning at least four camera frames. Consecutive
    // fast revisions can be closer together, including a brief disagreement.
    turn.readings=turn.readings.filter(r=>r.windowStart===ev.windowStart && ev.end-r.end<=2);
    const anchor=turn.readings.findLastIndex(r=>ev.end-r.end>=0.16);
    const recent=anchor<0?[]:turn.readings.slice(anchor);
    const prior=recent[0];
    let common=0;
    while(prior && common<prior.words.length && recent.every(r=>normal(r.words[common]?.text)===normal(prior.words[common].text)))common++;
    const anchorReading=prior && {...prior,words:prior.words.slice(0,common)};
    const next=mode==="continuous"?continuousDraft(ev,anchorReading,predict):proposal(ev,anchorReading,mode,predict);
    turn.readings.push({windowStart:ev.windowStart,end:ev.end,
      words:mode==="continuous"&&!freshMovement(ev)?[]:ev.words});
    const eligible = turn.base.concat(next.words), seen = turn.base.concat(ev.words.map(w=>normal(w.text)));
    if(automaticMode(mode)){
      if(!ev.evidenceOnly)reconcileAutomatic(turn,seen,eligible,false,ev.captureWall,{
        observed:turn.base.length+next.observed,forecastUntil:clock()+1000});
      if (mode === "predictive" && !ev.evidenceOnly && next.suggestion.release && ev.motionFresh) {
        candidatePhraseId=turn.id;
        output.prepareCandidate?.(next.suggestion.release); // Local synthesis only.
      }else clearCandidate();
    }else if (mode !== "final") {
      reconcile(turn,seen,eligible,turn.base.length+next.observed,false,ev.captureWall,clock()+1000);
      clearCandidate();
    }
    return {...next, repair:turn.repair};
  }
  function final(ev, held, mode) {
    const turn = get(ev.phraseId);
    const automatic = automaticMode(mode);
    if(automatic && turn.ended)
      return {owns:true,repair:turn.repair,sounded:!!turn.spoken?.length};
    turn.revision=ev.revision??(turn.revision||0)+1;
    const segment = automatic && typeof ev.releaseText==="string"
      ? phraseWords(ev.releaseText) : ev.words.map(w=>normal(w.text));
    const complete = turn.base.concat(segment);
    const tail = !ev.continues;
    const owns = mode !== "final" || turn.jobs.some(j => j.state === "started" || j.state === "queued") || turn.repair;
    turn.waitForFinal=false;
    if(automatic){
      if(held || !complete.length)cancelTurn(turn);
      else{
        turn.repair=false;
        if(tail && ev.awaitingVoice===true && !output.getState().enabled){
          deferFinal(turn,complete,ev.endedAt,true,ev.partialEnd);
        }else reconcileAutomatic(turn,complete,complete,tail,ev.endedAt,{partial:ev.partialEnd});
      }
    }else if (mode==="manual") cancelTurn(turn);
    else if (owns) {
      if (held) {cancelTurn(turn); if (!tail || turn.jobs.some(j=>j.state==="started")) repair(turn);}
      else reconcile(turn, complete, complete, complete.length, tail, ev.endedAt, Infinity);
    } else if(tail)turn.legacyCount = complete.length;
    turn.base = complete;
    turn.readings = [];
    turn.ended = tail;
    clearCandidate();
    if (turns.size > 100) {
      for (const [id, old] of turns) {
        if (turns.size <= 100) break;
        if (old.ended && !deferredFinals.has(id) && !pending(old).length && !old.jobs.some(j=>j.id===output.getState().playingId)) {
          old.jobs.forEach(j=>byJob.delete(j.id)); turns.delete(id);
        }
      }
    }
    return {owns, repair:turn.repair, sounded:turn.jobs.some(j=>j.state==="started")};
  }
  function start(id) {
    const entry = byJob.get(id);
    if (!entry || entry.job.state !== "queued") return false;
    const {turn,job} = entry;
    job.state = "started";
    if(job.kind==="correction")delete turn.interruptedAt;
    turn.spoken=job.caption||turn.base.slice(0,turn.legacyCount).concat(turn.jobs.filter(j=>j.state==="started").flatMap(j=>j.words));
    onStart({phraseId:turn.id, jobId:job.id,revision:job.meta.revision,kind:job.kind, wordCount:job.words.length,
      text:turn.spoken.join(" ")});
    return true;
  }
  function failed(id) {
    const entry = byJob.get(id);
    if (!entry) return;
    // An expired forecast that never started is an abstention. Capture and later
    // confirmed speech can continue without asking the speaker to repair it.
    if (entry.job.state === "queued" && entry.job.activeUntil < clock()) {
      discard(entry.turn,entry.job);
      return;
    }
    if(entry.job.caption){
      if(entry.job.state==="started")entry.turn.interruptedAt=entry.job.at;
      // Rendering a later forecast can fail while an earlier utterance is
      // still playing. Let it finish and reconsider the rest at phrase end.
      cancelTurn(entry.turn);
      entry.turn.waitForFinal=true;
    }else repair(entry.turn);
  }
  function limitMovement(moving) {
    for (const turn of turns.values()) for (const job of pending(turn)) {
      if (job.activeUntil !== Infinity && ((job.kind==="forecast" && !moving) || clock() > job.activeUntil)) discard(turn,job);
    }
  }
  // Output can independently stop or change provider. Release abandoned reservations
  // so a stale range can never stand in front of the next approved range.
  function syncOutput(state) {
    const active = new Set([...state.pendingIds, state.generatingId, state.playingId]);
    for (const turn of turns.values()) for (const job of pending(turn)) {
      if (!active.has(job.id)) {job.state="cancelled";byJob.delete(job.id);}
    }
    if(!state.enabled){
      // An initializing provider reports disabled until its voice is ready.
      // Explicit mute, provider changes, and session stop call pause/reset.
      for(const [id,entry] of deferredFinals){
        if(!entry.startup)deferredFinals.delete(id);
        else if(clock()>=entry.expires)skipDeferred(entry,"Voice wait expired");
      }
    }else if(!state.atCapacity && deferredFinals.size && !retryScheduled && !draining){
      retryScheduled=true;
      queueMicrotask(()=>{
        retryScheduled=false;
        drainDeferred();
      });
    }
  }
  function pause(id) {
    if (id == null) {
      deferredFinals.clear();
      for (const turn of turns.values()) {cancelTurn(turn);turn.readings=[];}
    } else if (turns.has(id)) {deferredFinals.delete(id);repair(turns.get(id));}
  }
  function pauseOpen(id) {
    for(const turn of turns.values()){
      if(turn.ended || (id!=null && turn.id!==id))continue;
      for(const job of pending(turn)){
        // An earlier segment of a long, open phrase can already be final.
        if(job.at+job.words.length>turn.base.length)discard(turn,job);
      }
      turn.readings=[];
    }
    if(id==null || id===candidatePhraseId)clearCandidate();
  }
  function endPhrase(id) {
    const turn=turns.get(id);
    if(!turn || turn.ended)return;
    // Blank reads can finish without any final transcript event. Their
    // provisional jobs and agreement history have no later owning segment.
    cancelTurn(turn);
    for(const job of turn.jobs)byJob.delete(job.id);
    deferredFinals.delete(id);
    turns.delete(id);
  }
  function reset() {pause();turns.clear();byJob.clear();}
  return {draft, final, start, failed, limitMovement, syncOutput, pause, pauseOpen, endPhrase, reset};
}
