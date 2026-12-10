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
  let cutoff = impossible;
  // Blank and EOS are handled separately. Always retain each beam's final token for repeats.
  for (let id = 1; id < size - 1; id++) {
    const score = values[offset + id];
    if (!(score > cutoff) || !Number.isFinite(score)) continue;
    let pos = best.length;
    while (pos && values[offset + best[pos - 1]] < score) pos--;
    best.splice(pos, 0, id);
    if (best.length > count) best.pop();
    if (best.length === count) cutoff = values[offset + best[count-1]];
  }
  return best;
}
export function alignedTokenWords(ids, frames, tokens, fps, values) {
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

// Exact CTC forward scores. Candidate sentences often share most of their
// tokens; each distinct prefix needs only two states, ending in blank or token.
function alignmentScores(values, size, sequences) {
  const nodes=[{parent:-1,id:-1,children:new Map()}];
  const ends=sequences.map(ids=>{
    let index=0;
    for (const id of ids) {
      const children=nodes[index].children;
      if (!children.has(id)) {
        children.set(id,nodes.length);
        nodes.push({parent:index,id,children:new Map()});
      }
      index=children.get(id);
    }
    return index;
  });
  const blank=new Float64Array(nodes.length).fill(impossible);
  const token=new Float64Array(nodes.length).fill(impossible);
  blank[0]=0;
  for (let offset=0; offset<values.length; offset+=size) {
    const separator=logAdd(values[offset],values[offset+size-1]);
    // Children were added after their parents. Reverse order keeps the
    // parent's previous frame available until all its children have read it.
    for (let i=nodes.length-1; i>0; i--) {
      const {parent,id}=nodes[i];
      const nextBlank=logAdd(blank[i],token[i])+separator;
      let mass=logAdd(token[i],blank[parent]);
      if (id!==nodes[parent].id) mass=logAdd(mass,token[parent]);
      token[i]=mass+values[offset+id];
      blank[i]=nextBlank;
    }
    blank[0]+=separator;
  }
  return ends.map(i=>logAdd(blank[i],token[i]));
}
export function alignmentLogScore(values, size, ids) {
  return alignmentScores(values,size,[ids])[0];
}
export function decodeAlternatives(values, tokens, {width = 8, symbols = 8, fps = 25, exact = false, includeTokens = false} = {}) {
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
        entry = {key, previousIds:source.ids, appended:extend?id:null,
          blank: impossible, token: impossible, best: impossible, previousFrames:[], emitted:false};
        next.set(key, entry);
      }
      entry[ending] = logAdd(entry[ending], mass);
      // Emission anchors from a representative alignment; the text score sums all retained paths.
      if (mass > entry.best) {
        entry.best = mass;
        entry.previousFrames = source.frames;
        entry.emitted = extend;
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
    // Most extensions are pruned. Copy the sequence and its best alignment
    // only for the prefixes that will actually be expanded at the next frame.
    for (const entry of beam) {
      entry.ids = entry.appended===null ? entry.previousIds : [...entry.previousIds,entry.appended];
      entry.frames = entry.emitted ? [...entry.previousFrames,t] : entry.previousFrames;
    }
  }
  const readings = new Map();
  const bestTokenization = new Map();
  if(exact && !beam.some(item=>item.key===greedy.ids.map(id=>","+id).join(""))) beam.push(greedy);
  const exactScores=exact?alignmentScores(values,size,beam.map(item=>item.ids)):null;
  for (const [i,item] of beam.entries()) {
    const words = alignedTokenWords(item.ids, item.frames, tokens, fps, values), text = words.map(w => w.text).join(" ");
    const total=exact ? exactScores[i] : item.total;
    const other = readings.get(text);
    const reading = other ?? {text, words, visualLogScore: total};
    if (other) reading.visualLogScore = logAdd(other.visualLogScore, total);
    else readings.set(text, reading);
    // Score the strongest single tokenization with the trained decoder while
    // retaining all tokenizations' probability mass in the visual score.
    if (includeTokens && (!other || total > bestTokenization.get(text))) {
      bestTokenization.set(text, total);
      reading.tokenIds = item.ids;
    }
  }
  return [...readings.values()].sort((a, b) => b.visualLogScore - a.visualLogScore);
}
