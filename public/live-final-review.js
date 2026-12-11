const spelling = word => word.text.normalize("NFKC").toLowerCase().replace(/[’‘]/g,"'").trim();
const middle = word => (word.start + word.end) / 2;

// Align at word level. Time breaks equal-edit-distance ties between repeated words.
function disagreements(raw, alternative) {
  const n=raw.length, m=alternative.length;
  const costs=Array.from({length:n+1},()=>new Float64Array(m+1));
  const moves=Array.from({length:n+1},()=>new Uint8Array(m+1));
  for(let i=1;i<=n;i++){costs[i][0]=i;moves[i][0]=1;}
  for(let j=1;j<=m;j++){costs[0][j]=j;moves[0][j]=2;}
  for(let i=1;i<=n;i++)for(let j=1;j<=m;j++){
    const a=raw[i-1], b=alternative[j-1];
    const timing=Math.min(1,Math.abs(middle(a)-middle(b)))/(10*(n+m));
    const replace=costs[i-1][j-1]+(spelling(a)===spelling(b)?0:1)+timing;
    const remove=costs[i-1][j]+1, insert=costs[i][j-1]+1;
    const best=Math.min(replace,remove,insert);
    costs[i][j]=best;
    moves[i][j]=replace===best?0:remove===best?1:2;
  }
  const conflicts=[];
  let i=n, j=m;
  while(i||j){
    const move=moves[i][j];
    const a=move===2?null:raw[--i], b=move===1?null:alternative[--j];
    if(a&&b&&spelling(a)===spelling(b))continue;
    // A substitution/deletion belongs to the raw word's time. An insertion
    // belongs to its rival emission. Each event is owned by one committed slice.
    conflicts.push({at:middle(a||b),raw:a?.text||"",alternative:b?.text||""});
  }
  return conflicts.reverse();
}

export function reviewFinalAlternatives(raw,hypotheses,from,to) {
  const valid=(hypotheses||[]).filter(h=>Number.isFinite(h.visualLogScore)&&Array.isArray(h.words));
  if(!valid.length)return {checked:false,conflicts:[]};
  const best=Math.max(...valid.map(h=>h.visualLogScore));
  const conflicts=[];
  const seen=new Set();
  for(const h of valid){
    // Initial research gate: approximate beam scores within a 10:1 ratio
    // remain plausible. This margin is not a calibrated error probability.
    if(h.visualLogScore < best-Math.log(10))continue;
    for(const issue of disagreements(raw,h.words)){
      const key=[issue.at,issue.raw,issue.alternative].join("|");
      if(issue.at>=from && issue.at<=to && !seen.has(key)){
        seen.add(key);conflicts.push(issue);
      }
    }
  }
  return {checked:true,conflicts};
}
export function ownedReview(review, start, end) {
  return {checked:review?.checked===true,
    conflicts:(review?.conflicts||[]).filter(r=>r.at>=start&&r.at<end)};
}
export function finalNeedsReview(mode,review) {
  return !["continuous","predictive","final"].includes(mode) && (review?.checked!==true || !!review.conflicts.length);
}

export function finalCaptionDisposition(reading) {
  const auto=String(reading.text||"").trim(), raw=String(reading.rawText??auto).trim();
  const proposal=String(reading.reviewCandidate?.text||"").trim();
  const text=proposal||auto, requiresConfirmation=!!proposal||!!reading.selectionReview;
  const alternatives=[...new Set([raw,...(reading.alternateTexts||[])])].filter(s=>s && s!==text);
  return {text,raw,requiresConfirmation,releaseText:requiresConfirmation?null:text,
    words:proposal?reading.reviewCandidate.words:reading.words,alternatives};
}

// Isolated mouthing supplies very little sentence context. Do not treat even
// high CTC peaks on this short span as independent confirmation of the words.
export function shortReplyReview(reading, personallySupported) {
  const count = reading.words?.length || 0;
  if (!count || count > 2 || reading.continues) return "";
  if (reading.finalReview?.conflicts?.length) return "Competing short readings · confirm";
  if (Number.isFinite(reading.minSourceCropWidthPx) && reading.minSourceCropWidthPx < 64) return "Small mouth image · move closer and check the words";
  if (Number.isFinite(reading.fps) && reading.fps < 20) return "Few camera frames · check the words";
  if (personallySupported) return "";
  const motion = reading.activeMotionSeconds;
  if (Number.isFinite(motion) && motion > 0 && motion <= 1.25) return "Short reply · confirm the wording";
  return "";
}
