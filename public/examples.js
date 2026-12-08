"use strict";

// Illustrative trajectories drawn from keyframes. They contain no recordings or human measurements.
const CueExamples = (() => {
  // Columns are relative time, extra inner lip opening and change in corner-to-corner width.
  // Distances use an outer-eye span as the unit, as in the live mesh extractor.
  const shapes = {
    kopi: [[0,0,0],[0.13,0.060,-0.045],[0.27,0.150,-0.112],[0.42,0.096,-0.068],[0.53,0.003,-0.028],[0.67,0.067,0.064],[0.79,0.088,0.108],[0.9,0.042,0.054],[1,0,0]],
    repeat: [[0,0,0],[0.13,0.036,-0.018],[0.27,0.084,-0.020],[0.42,0.052,0.012],[0.53,0.002,0.001],[0.67,0.053,0.090],[0.79,0.068,0.145],[0.9,0.038,0.094],[1,0,0]],
    wait: [[0,0,0],[0.11,0.032,-0.138],[0.23,0.091,-0.132],[0.39,0.158,-0.050],[0.53,0.174,0.046],[0.68,0.129,0.118],[0.84,0.049,0.083],[1,0,0]],
    unknown: [[0,0,0],[0.12,0.197,-0.140],[0.25,0.011,0.005],[0.39,0.235,-0.102],[0.55,0.009,0.026],[0.71,0.225,-0.088],[0.88,0.177,-0.092],[1,0,0]]
  };

  const enrollment = [
    {duration:1220,gain:0.85,spread:0.92,timing:-0.025,phase:0.4},
    {duration:1360,gain:0.96,spread:1.10,timing:0.018,phase:1.7},
    {duration:1180,gain:1.08,spread:0.96,timing:0.036,phase:3.1},
    {duration:1280,gain:1.15,spread:1.04,timing:-0.016,phase:4.8}
  ];
  // New tempo, amplitude and jitter phase are reserved for displayed test examples.
  const query = {duration:1315,gain:1.02,spread:1.015,timing:0.008,phase:2.6};

  function sample(keys, progress) {
    if (progress <= 0 || progress >= 1) return [0,0];
    const i = keys.findIndex(key => key[0] >= progress);
    const previous = keys[i-1], next = keys[i];
    const linear = (progress-previous[0])/(next[0]-previous[0]);
    const curve = linear*linear*(3-2*linear);
    return [1,2].map(k => previous[k]+curve*(next[k]-previous[k]));
  }

  function shapeAt(name, progress) {
    if (name === "still") return [0,0];
    if (name === "ambiguous") {
      const a = sample(shapes.kopi,progress), b = sample(shapes.repeat,progress);
      return a.map((value,k) => 0.5*value + 0.5*b[k]);
    }
    return sample(shapes[name],progress);
  }

  function makeFrames(name, take) {
    if (!Object.hasOwn(shapes,name) && name !== "ambiguous" && name !== "still") {
      throw new RangeError("Unknown illustrative trajectory: " + name);
    }
    const result = [];
    for (let t=0; t<=2100; t+=50) {
      const progress = Math.max(0, Math.min(1,(t-350)/take.duration));
      const warped = progress + take.timing*Math.sin(2*Math.PI*progress);
      const [openingChange,widthChange] = shapeAt(name,warped);
      const jitter = Math.sin(t*0.029+take.phase);
      const gap = 0.006 + openingChange*take.gain + 0.0012*jitter;
      const width = 0.600 + widthChange*take.spread + 0.0018*Math.cos(t*0.024+take.phase);
      const lipThickness = 0.095 + Math.max(0,-widthChange)*0.13;
      const roundness = (lipThickness + gap)/width;
      const chin = 0.708 + 0.72*openingChange*take.gain + 0.0015*jitter;
      result.push({t,v:[gap,width,roundness,chin]});
    }
    return result;
  }

  function bank() {
    const matcher = typeof SpeechMatch !== "undefined" ? SpeechMatch : require("./engine.js");
    return Object.fromEntries(["kopi","repeat","wait"].map(name => [name,enrollment.map(take => {
      const result = matcher.prepare(makeFrames(name,take),"mesh");
      if (!result.ok) throw new Error("Illustrative enrollment failed for " + name);
      return result.trace;
    })]));
  }

  return {bank,frames:name => makeFrames(name,query)};
})();

if (typeof module !== "undefined" && module.exports) module.exports = CueExamples;
