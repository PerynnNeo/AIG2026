// Prefix beam search over the same per-frame log probabilities used by the greedy reader.
const impossible = -Infinity;
function logAdd(a, b) {
  if (a === impossible) return b;
  if (b === impossible) return a;
  const high = Math.max(a, b);
  return high + Math.log1p(Math.exp(Math.min(a, b) - high));
}
function bestSymbols(values, offset, size, count) {
  const best = [];
  // Blank and EOS are handled separately. Always retain each beam's final token for repeats.
  for (let id = 1; id < size - 1; id++) {
    const score = values[offset + id];
    if (!Number.isFinite(score) || (best.length === count && score <= values[offset + best.at(-1)])) continue;
    let pos = best.length;
    while (pos && values[offset + best[pos - 1]] < score) pos--;
    best.splice(pos, 0, id);
    if (best.length > count) best.pop();
  }
  return best;
}
function toWords(ids, frames, tokens, fps, values) {
  const words = [];
  ids.forEach((id, i) => {
    const piece = tokens[id];
    if (typeof piece !== "string" || piece === "<unk>") {
      words.push({text: "�", start: frames[i] / fps, end: (frames[i] + 1) / fps});
      return;
    }
    if (piece.startsWith("▁") || !words.length) words.push({text: "", start: frames[i] / fps, peaks: []});
    const word = words.at(-1);
    word.text += piece.replaceAll("▁", "");
    word.end = (frames[i] + 1) / fps;
    word.peaks?.push(Math.exp(Math.min(0, values[frames[i] * tokens.length + id])));
  });
  return words.filter(w => w.text).map(({peaks, ...w}) => ({
    ...w, score: peaks?.length ? peaks.reduce((sum, x) => sum+x, 0)/peaks.length : null
  }));
}

// Sum every alignment for one proposed token sequence. Scoring greedy and beam
// paths identically avoids giving the greedy sequence an artificial disadvantage.
export function alignmentLogScore(values, size, ids) {
  const n = ids.length * 2 + 1, steps = values.length / size;
  let old = new Float64Array(n).fill(impossible), next = new Float64Array(n);
  old[0] = 0;
  for (let t=0; t<steps; t++) {
    const offset=t*size, blank=logAdd(values[offset],values[offset+size-1]);
    const end=Math.min(n,2*t+2);
    next.fill(impossible);
    for (let s=0; s<end; s++) {
      const i=(s-1)>>1, isToken=!!(s%2);
      let mass=s ? logAdd(old[s],old[s-1]) : old[s];
      if (isToken && i>0 && ids[i]!==ids[i-1]) mass=logAdd(mass,old[s-2]);
      next[s]=mass+(isToken?values[offset+ids[i]]:blank);
    }
    [old,next]=[next,old];
  }
  return n===1 ? old[0] : logAdd(old[n-1],old[n-2]);
}
export function decodeAlternatives(values, tokens, {width = 8, symbols = 8, fps = 25, exact = false} = {}) {
  const size = tokens.length, steps = values.length / size;
  if (!Number.isInteger(steps) || steps <= 0 || size < 3) throw Error("Invalid CTC score grid.");
  let beam = [{ids: [], key: "", blank: 0, token: impossible, best: 0, frames: [], total: 0}];
  const greedy={ids:[],frames:[]};
  let previous=-1;
  for (let t = 0; t < steps; t++) {
    const offset = t * size, top = bestSymbols(values, offset, size, symbols);
    const blank = logAdd(values[offset], values[offset + size - 1]);
    if (exact) {
      let best=top[0]??0;
      if(values[offset]>=values[offset+best])best=0;
      if(values[offset+size-1]>values[offset+best])best=size-1;
      if(best!==previous && best!==0 && best!==size-1){greedy.ids.push(best);greedy.frames.push(t);}
      previous=best;
    }
    const next = new Map();
    function add(source, id, mass, ending, extend) {
      if (!Number.isFinite(mass)) return;
      const key = extend ? source.key + "," + id : source.key;
      let entry = next.get(key);
      if (!entry) {
        entry = {key, ids: extend ? [...source.ids, id] : source.ids,
          blank: impossible, token: impossible, best: impossible, frames: []};
        next.set(key, entry);
      }
      entry[ending] = logAdd(entry[ending], mass);
      // Emission anchors from a representative alignment; the text score sums all retained paths.
      if (mass > entry.best) {
        entry.best = mass;
        entry.frames = extend ? [...source.frames, t] : source.frames;
      }
    }
    for (const entry of beam) {
      const last = entry.ids.at(-1);
      add(entry, null, entry.total + blank, "blank", false);
      const candidates = last !== undefined && !top.includes(last) ? [...top, last] : top;
      for (const id of candidates) {
        const score = values[offset + id];
        if (id === last) {
          add(entry, id, entry.token + score, "token", false);
          add(entry, id, entry.blank + score, "token", true);
        } else add(entry, id, entry.total + score, "token", true);
      }
    }
    beam = Array.from(next.values());
    beam.forEach(entry => { entry.total = logAdd(entry.blank, entry.token); });
    beam.sort((a, b) => b.total - a.total);
    beam.length = Math.min(width, beam.length);
  }
  const readings = new Map();
  if(exact && !beam.some(item=>item.key===greedy.ids.map(id=>","+id).join(""))) beam.push(greedy);
  for (const item of beam) {
    const words = toWords(item.ids, item.frames, tokens, fps, values), text = words.map(w => w.text).join(" ");
    const total=exact ? alignmentLogScore(values,size,item.ids) : item.total;
    const other = readings.get(text);
    if (other) other.visualLogScore = logAdd(other.visualLogScore, total);
    else readings.set(text, {text, words, visualLogScore: total});
  }
  return [...readings.values()].sort((a, b) => b.visualLogScore - a.visualLogScore);
}
