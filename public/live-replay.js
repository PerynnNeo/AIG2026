// Replays a muted local clip in real time through the same camera interface as Live.
import {traceRow, listenerSummary} from './live-timing.js';
const field = document.getElementById("replay-file");
const status = document.getElementById("replay-status");
const exportButton = document.getElementById("export-trace");
const useCamera = document.getElementById("use-camera");
const notice = document.getElementById("replay-origin");
let source = null;
let player = null;
let url = null;
let capture = null;
let run = 0;
let log = [];
let clock = null;
let dropped = 0;
let origin = "webcam";
const selectedSpeechMode = () => document.getElementById("speech-mode-predictive").checked ? "predictive" : "continuous";
let mode = selectedSpeechMode();
let trial = null;
let trials = [];

function releasePlayer() {
  if (player) {
    player.onended = null;
    player.ontimeupdate = null;
    player.pause();
    player.removeAttribute("src");
    player.load();
    player.remove();
  }
  for (const track of capture?.getTracks() || []) track.stop();
  if (url) URL.revokeObjectURL(url);
  player = null;
  capture = null;
  url = null;
}
function beginLog(input, startedAt = performance.now()) {
  origin = input;
  mode = selectedSpeechMode();
  clock = startedAt;
  log = [];
  dropped = 0;
  exportButton.disabled = trials.length === 0;
}
function record(type, data) {
  if (!data) return;
  if (clock === null) beginLog("typed",Number.isFinite(data.atMs) ? data.atMs : performance.now());
  if (log.length >= 5000) { dropped++; return; }
  log.push(traceRow(type,data,clock,performance.now()));
  exportButton.disabled = false;
}
for (const kind of ["reading","decision","playback","timing"]) {
  window.addEventListener("rentak:" + kind, event => record(kind, event.detail));
}

async function openCamera(options, acquireCamera) {
  const token = ++run;
  releasePlayer();
  if (!source) {
    beginLog("webcam");
    return acquireCamera(options);
  }
  const video = document.createElement("video");
  if (typeof video.captureStream !== "function") throw Error("Local Live replay needs desktop Chrome or Edge. Rehearsal also accepts muted files.");
  player = video;
  video.muted = true;
  video.loop = true; // Keep a short file live while the receiving preview opens.
  video.playsInline = true;
  video.preload = "auto";
  video.hidden = true;
  document.body.append(video);
  url = URL.createObjectURL(source);
  video.src = url;
  try {
    await video.play();
    if (token !== run) throw new DOMException("Replay cancelled.", "AbortError");
    if (!video.videoWidth) throw Error("The browser could not decode a picture from this file. Choose an H.264 MP4 or a WebM video.");
    if (Number.isFinite(video.duration) && video.duration > 90) throw Error("Choose a video up to 90 seconds long.");
    const stream = video.captureStream();
    for (const audio of stream.getAudioTracks()) { stream.removeTrack(audio); audio.stop(); }
    if (!stream.getVideoTracks().length) throw Error("The browser could not capture frames from this video.");
    capture = stream;
    beginLog("local-video");
    status.textContent = "Replaying muted video at its recorded speed.";
    video.onended = () => {
      record("source", {kind:"clip-ended"});
      status.textContent = "Clip finished. Review the transcript or export its timing.";
      window.dispatchEvent(new Event("rentak:source-ended"));
    };
    // Some recorded WebM files lack a duration in the header.
    video.ontimeupdate = () => {
      if (video.currentTime < 90 || video.ended || video.paused) return;
      video.pause();
      video.onended?.();
    };
    return stream;
  } catch (error) {
    if (token === run) releasePlayer();
    throw error;
  }
}

async function rewindForCapture(signal){
  const video=player;
  if(!video || !source)return;
  if(signal.aborted)throw new DOMException("Replay cancelled.","AbortError");
  // A playing stream has to deliver a preview before the reader attaches.
  // Rewind after attaching so preview startup cannot use up the opening words.
  if(video.currentTime>0){
    await new Promise((resolve,reject)=>{
      const done=error=>{
        clearTimeout(timer);
        video.removeEventListener("seeked",sought);signal.removeEventListener("abort",abort);
        if(error)reject(error);else resolve();
      };
      const sought=()=>done(),abort=()=>done(new DOMException("Replay cancelled.","AbortError"));
      const timer=setTimeout(()=>done(Error("The clip could not return to its opening frame.")),3000);
      video.addEventListener("seeked",sought,{once:true});
      signal.addEventListener("abort",abort,{once:true});
      try{video.currentTime=0;}catch(error){done(error);}
    });
  }
  video.loop=false;
}

field.onchange = () => {
  const file = field.files[0];
  if (!file) return;
  source = file;
  notice.hidden = false;
  status.textContent = "Selected " + file.name + ". Start a live session to replay it.";
  useCamera.disabled = false;
};
useCamera.onclick = () => {
  source = null;
  field.value = "";
  notice.hidden = true;
  status.textContent = "The next live session will use your webcam.";
  useCamera.disabled = true;
};
const start = document.getElementById("start");
const stop = document.getElementById("stop");
function syncControls() {
  const active = !stop.hidden || start.disabled;
  field.disabled = active;
  useCamera.disabled = active || !source;
  if (stop.hidden && player) { ++run; releasePlayer(); }
}
new MutationObserver(syncControls).observe(stop, {attributes:true, attributeFilter:["hidden"]});
new MutationObserver(syncControls).observe(start, {attributes:true, attributeFilter:["disabled"]});
const trialStart = document.getElementById("trial-start");
const trialStop = document.getElementById("trial-stop");
const trialMethod = document.getElementById("trial-method");
const trialSetup = document.getElementById("trial-setup");
const observation = document.getElementById("trial-observation");
const trialStatus = document.getElementById("trial-status");
trialStart.onclick = () => {
  const selected = trialMethod.value;
  trial = {start:performance.now(), source:selected === "current" ? (source ? "local-video" : "webcam") : selected,
    mode:selected === "current" ? selectedSpeechMode() : "manual",
    warmup:trialSetup.value};
  trialStart.disabled = true;
  trialMethod.disabled = trialSetup.disabled = true;
  trialStop.hidden = false;
  trialStop.focus();
  document.getElementById("trial-repairs").value = "0";
  trialStatus.textContent = "Stop the timer when the listener understands or the attempt ends.";
};
trialStop.onclick = () => {
  if (!trial || trial.elapsedMs !== undefined) return;
  trial.elapsedMs = Math.round(performance.now() - trial.start);
  trialStop.hidden = true;
  observation.hidden = false;
  trialStatus.textContent = "Timer stopped. Record what the listener understood.";
  document.getElementById("trial-outcome").focus();
};
document.getElementById("trial-finish").onclick = () => {
  const repairsField = document.getElementById("trial-repairs");
  if (!trial || trial.elapsedMs === undefined || !repairsField.reportValidity() || repairsField.value === "") return;
  trials.push({...trial,
    outcome:document.getElementById("trial-outcome").value, repairs:Number(repairsField.value)});
  trial = null;
  trialStart.disabled = false;
  trialMethod.disabled = trialSetup.disabled = false;
  observation.hidden = true;
  exportButton.disabled = false;
  trialStatus.textContent = trials.length + " observed trial" + (trials.length === 1 ? "" : "s") + " ready to export.";
  const rows = listenerSummary(trials).map(group => {
    const row = document.createElement("li");
    const seconds = ms => (ms / 1000).toFixed(1) + " s";
    const time = group.understood ? " · median " + seconds(group.medianMs) + " · 95th percentile " + seconds(group.p95Ms) : "";
    row.textContent = [group.source, group.mode, group.warmup].join(" · ") + " · " + group.understood + "/" + group.attempted + " understood" + time;
    return row;
  });
  document.getElementById("trial-totals").replaceChildren(...rows);
  trialStart.focus();
};
exportButton.onclick = () => {
  const blob = new Blob([JSON.stringify({version:2, source:origin, mode, traceStartMs:clock,
    clock:"controller-performance-ms", captureClock:"reader-capture-relative-ms",
    droppedEvents:dropped, events:log, trials, listenerSummary:listenerSummary(trials)}, null, 2)], {type:"application/json"});
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "rentak-turn-timing.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
window.rentakReplay = {openCamera, rewindForCapture, hasClip:()=>Boolean(source)};
window.addEventListener("pagehide", () => { ++run; releasePlayer(); source = null; log = []; });
