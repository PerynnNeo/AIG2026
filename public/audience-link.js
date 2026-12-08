export function createAudienceLink(onChange, onLoss) {
  let child, port, nonce, timer, armed = false, caption = '', sequence = 0, current;
  const controller = window, origin = controller.location.origin;
  function state() { return { audienceOpen: Boolean(child), audienceArmed: armed }; }
  function cancel() {
    if (!current) return;
    clearTimeout(current.watchdog);
    port?.postMessage({ type: 'cancel', seq: current.seq });
    current = undefined;
  }
  function disconnect() {
    cancel();
    clearInterval(timer);
    port?.close();
    if (child && !child.closed) child.close();
    child = port = undefined;
    nonce = undefined;
    armed = false;
    onChange();
  }
  function lose() { disconnect(); onLoss(); }
  function handshake(event) {
    if (!child || event.origin !== origin || event.source !== child ||
        event.data?.type !== 'rentak-audience-ready' || event.data.nonce !== nonce) return;
    if (port) { lose(); return; }
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({data}) => {
      if (port !== channel.port1) return;
      if (data?.type === 'activated') { armed = true; onChange(); return; }
      if (data?.type === 'leaving') { lose(); return; }
      const job = current;
      if (!job || data?.seq !== job.seq) return;
      if (data.type === 'buffered') {
        if (!job.valid()) { cancel(); job.failed(new DOMException('Phrase changed before playback.', 'AbortError')); return; }
        port.postMessage({type:'release', seq:job.seq});
      } else if (data.type === 'started') {
        if (!job.started) {
          job.started = true;
          const receivedAtMs = performance.now();
          const at = Number.isFinite(data.at) ? data.at - performance.timeOrigin : receivedAtMs;
          job.onStart(at, {receivedAtMs, estimatedOutputAtMs:Number.isFinite(data.outputAt) ? data.outputAt - performance.timeOrigin : undefined});
        }
      } else if (data.type === 'ended' || data.type === 'failed') {
        clearTimeout(job.watchdog);
        current = undefined;
        if (data.type === 'ended' && job.started) {
          const receivedAtMs = performance.now();
          job.onEnd(Number.isFinite(data.at) ? data.at - performance.timeOrigin : receivedAtMs,{receivedAtMs});
        }
        else job.failed(new Error('Audience audio could not play. Check the Audience tab.'));
      }
    };
    child.postMessage({type:'rentak-audience-connect', nonce}, origin, [channel.port2]);
    port.postMessage({type:'caption', text:caption});
  }
  controller.addEventListener('message', handshake);
  function open() {
    if (child && !child.closed) { child.focus(); return; }
    if (child) lose();
    nonce = crypto.randomUUID();
    const url = new URL('audience.html', location.href);
    url.hash = nonce;
    child = window.open(url.href, '_blank');
    if (!child) throw new Error('Allow the Audience tab to open, then select Open call tab again.');
    timer = setInterval(() => { if (child?.closed) lose(); }, 300);
    onChange();
  }
  function play(audio, valid, onStart, onEnd, failed) {
    if (!armed || !port || child?.closed) throw new Error('Select Enable audio in the Audience tab.');
    if (current) throw new Error('An Audience phrase is still playing.');
    const seq = ++sequence;
    current = {seq, valid, onStart, onEnd, failed};
    const samples = audio.samples.slice();
    const timeout = Math.ceil(1000 * samples.length / audio.sampleRate) + 15000;
    current.watchdog = setTimeout(() => { if (current?.seq === seq) { cancel(); failed(new Error('Audience playback timed out. Reopen the call tab.')); } }, timeout);
    port.postMessage({type:'buffer',seq,samples,rate:audio.sampleRate}, [samples.buffer]);
  }
  return {state, open, play, cancel, disconnect,
    setCaption(text) {
      if (caption === text) return;
      caption = text;
      port?.postMessage({type:'caption',text});
    },
    dispose() { disconnect(); controller.removeEventListener('message', handshake); }
  };
}
