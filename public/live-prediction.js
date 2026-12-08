// Small startup vocabulary, available before the packaged conversational corpus loads.
// Model weights rank continuations; they do not measure a speaker's intent.
const seed = [
  "as soon as possible", "as soon as we arrive", "as soon as you can", "as soon as I can",
  "I want to leave", "I want to go outside", "I want to tell you something", "I want some water",
  "a cup of tea", "a cup of water", "a cup of coffee", "a cup of milk",
  "in front of me", "in front of the house", "in front of us",
  "one of the chairs", "one of the cups", "one of the windows", "one of my friends",
  "could you pass me the salt", "could you pass that to Mum", "could you pass",
  "can we meet on Thursday", "can we meet after four", "can we meet",
  "I can go", "I can't go", "I need a hand", "I need water", "I need to rest",
  "let me know", "let me finish", "let me check", "thank you", "no thank you",
  "we are going to meet today", "we are going to visit Mum", "they are going to call",
  "you are going to enjoy this", "we are going to stay here", "we are going home",
  "I am ready to leave", "I am ready to listen", "I am ready to start", "I am ready to try",
  "please feel free to call", "please feel free to ask", "please feel free to stay",
  "feel free to sit with us", "I am able to answer", "I am able to go", "I am able to explain",
  "I will try again", "I will try tomorrow", "please bring the book", "please bring my bag",
  "please bring some water", "could you help me", "could you help us", "could you help"
];
export const normal = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[’‘]/g, "'").trim();

// Private captions may advance on one strongly supported reading, or when
// consecutive windows agree. Trim an unsupported suffix as soon as it changes.
export function previewWords(reading,previous){
  const sameWindow=previous?.phraseId===reading.phraseId && previous.windowStart===reading.windowStart &&
    reading.end>previous.end;
  const hypotheses=(reading.hypotheses||[]).filter(h=>Number.isFinite(h.visualLogScore));
  const best=Math.max(-Infinity,...hypotheses.map(h=>h.visualLogScore));
  const close=hypotheses.filter(h=>h.visualLogScore>=best-Math.log(10));
  let length=0, repeated=!!sameWindow, agrees=close.length>0;
  for(const word of reading.words){
    const token=normal(word.text);
    repeated=repeated && token===normal(previous.words[length]?.text);
    agrees=agrees && close.every(h=>token===normal(h.words[length]?.text));
    if(!repeated && !(agrees && word.score>=0.75))break;
    length++;
  }
  return reading.words.slice(0,length);
}
const tokenize = value => normal(value).match(/[\p{L}\p{N}']+/gu) || [];
const functionWords = new Set(["a","an","the","as","of","to","for","and","is","be","with"]);
const edgeWords = new Set([...functionWords, "soon", "very", "quite", "also", "still",
  "ready", "going", "free", "able", "trying", "looking", "likely", "about"]);
const sensitive = new Set(["can","cannot","can't","could","couldn't","won't","will","wouldn't","would","may",
  "yes","no","not","never","only","before","after","left","right","more","less","i","me","you","he","him",
  "she","her","they","them","we","us","my","mine","your","yours","his","hers","our","ours","their","theirs",
  "that","this","those","these","it","its","at","monday","tuesday","wednesday","thursday","friday",
  "saturday","sunday","one","two","three","four","five","six","seven","eight","nine","ten","zero"]);
function indexSentences(sentences) {
  const two = new Map(), one = new Map();
  function increment(table, key, word) {
    if (!table.has(key)) table.set(key,new Map());
    const row=table.get(key);
    row.set(word,(row.get(word)||0)+1);
  }
  for (const sentence of sentences) {
    const words = [...tokenize(sentence), "<end>"];
    for (let i = 1; i < words.length; i++) {
      increment(one,words[i-1],words[i]);
      if (i>=2) increment(two,words[i-2]+" "+words[i-1],words[i]);
    }
  }
  return {one,two};
}
export function savedEnglishPhrases(profile) {
  if (!Array.isArray(profile?.phrases)) return [];
  return [...new Set(profile.phrases.slice(0,256)
    .filter(p => /^en(?:[-_]|$)/i.test(p?.lang||"") && typeof p.message==="string")
    .map(p=>normal(p.message).slice(0,280)).filter(Boolean))];
}
export function makePredictor(sentences = seed, personal = [], corpus = null) {
  const base=corpus ? null : indexSentences(sentences);
  const own=indexSentences([...new Set(personal.filter(p=>typeof p==="string").map(normal))].slice(0,256));
  return words => {
    const key=words.slice(-2).map(normal).join(" "),last=normal(words.at(-1));
    const corpusExact=corpus?.two.get(key);
    const exact=corpus ? corpusExact?.counts : base.two.get(key), personalExact=own.two.get(key);
    const backoff=!exact&&!personalExact;
    const distribution=backoff ? corpus?.one.get(last) : corpusExact;
    const row=corpus ? distribution?.counts : backoff ? base.one.get(last) : exact;
    const personalRow=backoff?own.one.get(last):personalExact;
    const totalPersonal=[...(personalRow?.values()||[])].reduce((a,b)=>a+b,0);
    const candidates=new Set([...(row?.keys()||[]),...(personalRow?.keys()||[])]);
    const ranked=[...candidates].map(word=>{
      const count=row?.get(word)||0;
      // One person's whole phrasebook contributes at most one example per context.
      const boost=totalPersonal?(personalRow.get(word)||0)/totalPersonal:0;
      return {word,count,rank:count+boost};
    }).sort((a,b)=>b.rank-a.rank || a.word.localeCompare(b.word));
    if (!ranked.length) return {ranked,release:null};
    const [best,runner]=ranked;
    const total=distribution?.total ?? ranked.reduce((sum,item)=>sum+item.rank,0);
    // Backoff or phrasebook-only alternatives can be shown privately. An unheard
    // word also needs substantial evidence in the public two-word context.
    let release=false;
    if (!backoff && functionWords.has(best.word)) {
      // Pruned or unnamed continuations keep their full mass. Personal boosts rank
      // private alternatives but cannot raise a corpus candidate above its public gate.
      release=corpus ? Boolean(corpusExact && best.count>=8 && best.count/(total+1)>=0.80 &&
        best.count-Math.max(runner?.count||0,corpusExact.missing,1)>=3) :
        best.count>=3 && best.rank/(total+1)>=0.70 && best.rank-Math.max(runner?.rank||0,1)>=2;
    }
    return {ranked, release: release ? best.word : null};
  };
}
export const predictNext = makePredictor();
export function proposal(reading, previous, mode, predict = predictNext) {
  const words = reading.words.map(w => normal(w.text));
  const suggestion = predict(words);
  const empty = reason => ({words: [], observed: 0, reason, suggestion});
  if (mode === "final" || !reading.moving || reading.coverage < 0.88 || reading.fps < 18 ||
      !reading.hypotheses?.length || !previous || reading.windowStart !== previous.windowStart ||
      reading.end - previous.end < 0.16 || reading.ageMs > 1600) return empty("Waiting for fresh, tracked movement");
  const rivals = reading.hypotheses.filter(h => h.visualLogScore >= reading.hypotheses[0].visualLogScore - 2.3);
  const prior = previous.words.map(w => normal(w.text));
  let supported = 0;
  while (supported < words.length) {
    const w = words[supported], score = reading.words[supported].score;
    if (!w || !/^[a-z']+$/.test(w) || score < 0.45 || !Number.isFinite(score) || w !== prior[supported] ||
        !rivals.every(h => normal(h.words[supported]?.text) === w)) break;
    // Hold semantic endpoints and uncertain referents for additional right context or phrase review.
    if (sensitive.has(w) || (!edgeWords.has(w) && supported === words.length-1)) {
      if (supported === words.length - 1) break;
      if (sensitive.has(w) && (supported+1 >= words.length || rivals.some(h =>
          normal(h.words[supported+1]?.text) !== words[supported+1]))) break;
    }
    supported++;
  }
  // A rival can agree on the word after a pronoun or negation while that
  // following word still changes between reads. Speak the two together once
  // the continuation itself is eligible. The endpoint can release either.
  while(supported>0 && sensitive.has(words[supported-1]))supported--;
  const canForecast = mode === "predictive" && supported === words.length && words.length >= 2 &&
    suggestion.release && reading.words.at(-1).score >= 0.55 && reading.motionFresh &&
    rivals.every(h => h.words.length === words.length);
  const released = words.slice(0, supported);
  if (canForecast) released.push(suggestion.release);
  return {words: released, observed:supported, suggestion,
    reason: canForecast ? "One-word experimental forecast" : "Waiting for the next reliable word"};
}
