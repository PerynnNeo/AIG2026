// Timing exports intentionally exclude transcript, predictions, names, device labels and files.
const dimensions = ['kind','phraseId','jobId','releaseKind','policy','decision','stage','provider','route','audioPath'];
const measurements = ['captureStartMs','captureEndMs','availableAtMs','wordCount','wordsCount','latestFrameMs',
  'revision','playbackAttempt','receivedAtMs','estimatedOutputAtMs','inputEndedAtMs',
  'startupMs','firstCaptionMs','firstVoiceMs','captureToSealMs','queueMs','prepareMs','modelMs','decodeMs','resultAgeMs',
  'decodeCount','threadCount','minSourceCropWidthPx','activeMotionSeconds','reusedFrames','frontMs','encoderMs','nativeRoundTripMs'];

export function traceRow(type, detail, startMs, observedAtMs) {
  const atMs = Number.isFinite(detail.atMs) ? detail.atMs : observedAtMs;
  const row = {type,atMs,elapsedMs:Math.round(atMs - startMs)};
  for (const key of dimensions) {
    if (typeof detail[key] === 'string' || (['phraseId','jobId'].includes(key) && Number.isSafeInteger(detail[key]))) row[key] = detail[key];
  }
  for (const key of measurements) if (Number.isFinite(detail[key])) row[key] = detail[key];
  if (typeof detail.cacheHit === 'boolean') row.cacheHit = detail.cacheHit;
  if (typeof detail.reusedDecode === 'boolean') row.reusedDecode = detail.reusedDecode;
  return row;
}

// Quantiles use time to understood meaning. Failed turns stay in the denominator.
export function listenerSummary(trials) {
  const groups = new Map();
  for (const trial of trials) {
    const {source, mode, warmup} = trial;
    const key = JSON.stringify([source, mode, warmup]);
    if (!groups.has(key)) groups.set(key, {
      source, mode, warmup, attempted:0, independent:0, assisted:0, incorrect:0, abandoned:0, repairs:0, times:[]
    });
    const group = groups.get(key);
    group.attempted++;
    group[trial.outcome]++;
    group.repairs += trial.repairs;
    if (trial.outcome === 'independent' || trial.outcome === 'assisted') group.times.push(trial.elapsedMs);
  }
  return Array.from(groups.values(), ({times,...group}) => {
    times.sort((a,b) => a-b);
    const n = times.length;
    return {...group, understood:n,
      medianMs:n ? (times[Math.floor((n-1)/2)] + times[Math.floor(n/2)]) / 2 : null,
      p95Ms:n ? times[Math.ceil(0.95*n)-1] : null};
  });
}
