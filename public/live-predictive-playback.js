import {normal, proposal} from "./live-prediction.js";

export function createPredictivePlayback({output, predict, clock = () => performance.now(), onStart = () => {}, onDecision = () => {}}) {
  const turns = new Map(), byJob = new Map();
  let sequence = 0;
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
    output.clearCandidate?.();
  }
  function repair(turn) {
    cancelTurn(turn);
    const playing = output.getState().playingId;
    if (turn.jobs.some(j => j.id === playing)) output.cancel(playing);
    turn.repair = true;
  }
  function reserve(turn, at, words, kind, endedAt, activeUntil = Infinity) {
    if (!words.length || !output.getState().enabled) return false;
    const id = "predict-" + (++sequence), text = words.join(" ");
    const job = {id, at, words, state:"queued", kind, activeUntil};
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
    if (turn.ended || turn.repair || ev.end <= turn.lastEnd) return null;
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
    const next=proposal(ev,prior && {...prior,words:prior.words.slice(0,common)},mode,predict);
    turn.readings.push({windowStart:ev.windowStart,end:ev.end,words:ev.words});
    const eligible = turn.base.concat(next.words), seen = turn.base.concat(ev.words.map(w=>normal(w.text)));
    if (mode !== "final") {
      reconcile(turn,seen,eligible,turn.base.length+next.observed,false,ev.captureWall,clock()+1000);
      // The synthesis adapter decides whether this provider can prepare audio privately.
      if (mode === "predictive" && next.suggestion.release && ev.motionFresh && !turn.repair)
        output.prepareCandidate?.(next.suggestion.release);
      else output.clearCandidate?.();
    }
    return {...next, repair:turn.repair};
  }
  function final(ev, held, mode) {
    const turn = get(ev.phraseId);
    turn.revision=ev.revision??(turn.revision||0)+1;
    const complete = turn.base.concat(ev.words.map(w=>normal(w.text)));
    const tail = !ev.continues;
    const owns = mode !== "final" || turn.jobs.some(j => j.state === "started" || j.state === "queued") || turn.repair;
    if (mode==="manual") cancelTurn(turn);
    else if (owns) {
      if (held) {cancelTurn(turn); if (!tail || turn.jobs.some(j=>j.state==="started")) repair(turn);}
      else reconcile(turn, complete, complete, complete.length, tail, ev.endedAt, Infinity);
    } else if(tail)turn.legacyCount = complete.length;
    turn.base = complete;
    turn.readings = [];
    turn.ended = tail;
    output.clearCandidate?.();
    if (turns.size > 100) {
      for (const [id, old] of turns) {
        if (turns.size <= 100) break;
        if (old.ended && !pending(old).length && !old.jobs.some(j=>j.id===output.getState().playingId)) {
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
    onStart({phraseId:turn.id, jobId:job.id,revision:job.meta.revision,kind:job.kind, wordCount:job.words.length,
      text:turn.base.slice(0,turn.legacyCount).concat(turn.jobs.filter(j=>j.state==="started").flatMap(j=>j.words)).join(" ")});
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
    repair(entry.turn);
  }
  function limitMovement(moving) {
    for (const turn of turns.values()) for (const job of pending(turn)) {
      if (job.activeUntil !== Infinity && (!moving || clock() > job.activeUntil)) discard(turn,job);
    }
  }
  // Output can independently stop or change provider. Release abandoned reservations
  // so a stale range can never stand in front of the next approved range.
  function syncOutput(state) {
    const active = new Set([...state.pendingIds, state.generatingId, state.playingId]);
    for (const turn of turns.values()) for (const job of pending(turn)) {
      if (!active.has(job.id)) {job.state="cancelled";byJob.delete(job.id);}
    }
  }
  function pause(id) {
    if (id == null) {
      for (const turn of turns.values()) {cancelTurn(turn);turn.readings=[];}
    } else if (turns.has(id)) repair(turns.get(id));
  }
  function reset() {pause();turns.clear();byJob.clear();}
  return {draft, final, start, failed, limitMovement, syncOutput, pause, reset};
}
