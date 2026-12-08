import { estimateOutputMs } from './audio-clock.js';
const el = id => document.getElementById(id);
const nonce = location.hash.slice(1);
const owner = window.opener;
let port, context, prepared, playing, lastSeq = 0;
function clearAudio() {
  prepared = undefined;
  if (playing) {
    playing.onended = null;
    try { playing.stop(); } catch {}
    playing.disconnect();
    playing = undefined;
  }
}
function display(text) { el('released').textContent = text || 'Waiting for a released message.'; }
function disconnect() {
  clearAudio(); display('');
  port?.close(); port = undefined;
  el('arm').disabled = true;
  el('status').textContent = 'Conversation disconnected. Reopen Audience from Rentak.';
}
function message({data}) {
  if (!data || !port) return;
  if (data.type === 'caption') { if (typeof data.text === 'string') display(data.text); return; }
  if (!Number.isSafeInteger(data.seq) || data.seq < 1) return;
  if (data.type === 'cancel') { if (data.seq === lastSeq) clearAudio(); return; }
  if (data.type === 'buffer') {
    if (data.seq <= lastSeq) return;
    clearAudio(); lastSeq = data.seq;
    const rate = data.rate;
    try {
      if (context?.state !== 'running' || !(data.samples instanceof Float32Array) || !data.samples.length || !Number.isFinite(rate)) throw Error();
      const buffer = context.createBuffer(1,data.samples.length,rate);
      buffer.copyToChannel(data.samples,0); prepared = buffer;
      port.postMessage({type:'buffered',seq:lastSeq});
    } catch { port.postMessage({type:'failed',seq:lastSeq}); }
    return;
  }
  if (data.type === 'release' && data.seq === lastSeq && prepared) {
    const seq = lastSeq;
    try {
      if (context.state !== 'running') throw Error();
      playing = context.createBufferSource(); playing.buffer = prepared; prepared = undefined;
      playing.connect(context.destination);
      playing.onended = () => { playing?.disconnect(); playing = undefined; port?.postMessage({type:'ended',seq,at:performance.timeOrigin + performance.now()}); };
      const scheduled = context.currentTime;
      playing.start();
      const at = performance.timeOrigin + performance.now();
      const outputMs = estimateOutputMs(context,scheduled);
      port.postMessage({type:'started',seq,at,outputAt:Number.isFinite(outputMs) ? performance.timeOrigin + outputMs : undefined});
    } catch { clearAudio(); port.postMessage({type:'failed',seq}); }
  }
}
window.addEventListener('message', event => {
  if (port || !owner || event.source !== owner || event.origin !== location.origin || event.data?.type !== 'rentak-audience-connect' || event.data.nonce !== nonce || !event.ports[0]) return;
  port = event.ports[0]; port.onmessage = message;
  el('arm').disabled = false; el('status').textContent = 'Enable audio here, then share this tab with tab audio in your call.';
});
el('arm').onclick = async () => {
  try {
    const AudioContextType = window.AudioContext || window.webkitAudioContext;
    context ||= new AudioContextType(); await context.resume();
    if (!port || context.state !== 'running') throw Error();
    port.postMessage({type:'activated'});
    el('arm').hidden = true; el('status').textContent = 'Audio enabled. Share this tab with tab audio.';
  } catch { el('status').textContent = 'Audio could not start. Select Enable audio to retry.'; }
};
window.addEventListener('pagehide', () => { port?.postMessage({type:'leaving'}); disconnect(); context?.close().catch(()=>{}); });
if (owner && nonce) {
  owner.postMessage({type:'rentak-audience-ready', nonce}, location.origin);
  setInterval(() => { if (owner.closed && port) disconnect(); }, 500);
} else disconnect();
