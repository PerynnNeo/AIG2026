import {openWebcam} from './webcam.js';
import {bindCameraPicker} from './camera-picker.js';
import {startCameraPreview} from './camera-preview.js';

function playbackCounts(video) {
  let stats;
  try { stats = video.getVideoPlaybackQuality?.(); } catch { return null; }
  if (!Number.isFinite(stats?.totalVideoFrames) || !Number.isFinite(stats?.droppedVideoFrames)) return null;
  return {total:stats.totalVideoFrames, shown:stats.totalVideoFrames - stats.droppedVideoFrames};
}

export async function laptopCadenceSummary(video, track, signal, {sampleMs=3000, now=()=>performance.now()} = {}) {
  const first = track.rentakFrameCounts();
  const firstPlayback = playbackCounts(video);
  const started = now();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(), sampleMs);
    const cancel = () => finish(new DOMException('Camera test cancelled.', 'AbortError'));
    const lost = () => finish(Error('The laptop camera disconnected during the test. Reconnect it and retry.'));
    const failed = () => finish(Error('The laptop video preview stopped during the test. Reopen it and retry.'));
    function finish(error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      track.removeEventListener('ended', lost);
      video.removeEventListener('error', failed);
      if (error) reject(error); else resolve();
    }
    signal.addEventListener('abort', cancel, {once:true});
    track.addEventListener('ended', lost, {once:true});
    video.addEventListener('error', failed, {once:true});
    if (signal.aborted) cancel();
    else if (track.readyState === 'ended') lost();
  });
  const elapsed = (now() - started) / 1000;
  const last = track.rentakFrameCounts();
  const lastPlayback = playbackCounts(video);
  const received = (last.received - first.received) / elapsed;
  // Some engines expose the quality API but leave its counters at zero for
  // MediaStreams. Canvas drawing is measurable there; presentation is unknown.
  const presented = firstPlayback && lastPlayback && lastPlayback.total > 0 &&
    lastPlayback.total >= firstPlayback.total && lastPlayback.shown >= firstPlayback.shown;
  const preview = (presented ? lastPlayback.shown - firstPlayback.shown : last.drawn - first.drawn) / elapsed;
  const label = presented ? 'shown in preview' : 'drawn to canvas';
  let message = received.toFixed(1) + ' FPS received, ' + preview.toFixed(1) + ' FPS ' + label + '.';
  if (received - preview >= 4 && preview <= .75 * received) {
    message += ' The PC is processing fewer frames than it receives. Keep this tab visible and close other video tabs, then retry.';
  } else if (received < 14) {
    message += ' Fewer than 15 FPS are reaching this PC. Check the laptop camera settings and the network connection.';
  }
  return message;
}

export function bindLiveCamera() {
  const picker = document.getElementById('camera-input');
  const test = document.getElementById('camera-test');
  const result = document.getElementById('camera-result');
  const start = document.getElementById('start');
  const stop = document.getElementById('stop');
  const video = document.getElementById('cam');
  const placeholder = document.getElementById('cam-empty');
  const videoState = document.getElementById('video-state');
  let probe;
  let active = false;
  const refresh = bindCameraPicker(picker, 'Automatic');
  function controls() {
    picker.disabled = active || Boolean(probe);
    test.disabled = active;
    test.textContent = probe ? 'Cancel camera test' : 'Test camera';
  }
  async function acquire(options) {
    const stream = await openWebcam({...options, deviceId:picker.value, highDetail:true});
    void refresh();
    return stream;
  }
  test.onclick = async () => {
    if (probe) { probe.abort(); return; }
    if (active || !stop.hidden) return;
    const controller = new AbortController();
    probe = controller;
    start.disabled = true;
    controls();
    let stream;
    let showingPreview = false;
    result.textContent = 'Opening the selected camera…';
    try {
      stream = await acquire({signal:controller.signal, onStatus:text => { result.textContent = text; }});
      await startCameraPreview(video, stream, {signal:controller.signal});
      const track = stream.getVideoTracks()[0];
      const name = track?.rentakCameraLabel || track?.label || 'Camera';
      const resolution = name + ' delivered video at ' + video.videoWidth + ' × ' + video.videoHeight + '.';
      let cadence = '';
      if (typeof track?.rentakFrameCounts === 'function') {
        if (probe === controller && !active && !controller.signal.aborted && video.srcObject === stream) {
          showingPreview = true;
          placeholder.hidden = true;
          videoState.textContent = 'Preview';
        }
        result.textContent = 'Measuring the laptop feed and PC preview for 3 seconds…';
        cadence = ' ' + await laptopCadenceSummary(video, track, controller.signal);
      }
      result.textContent = resolution + ' Camera test complete.' + cadence;
    } catch (error) {
      result.textContent = controller.signal.aborted ? 'Camera test cancelled.' : error.message;
    } finally {
      stream?.getTracks().forEach(track => track.stop());
      if (video.srcObject === stream) {
        video.pause();
        video.srcObject = null;
        if (showingPreview && probe === controller) {
          placeholder.hidden = false;
          videoState.textContent = 'Off';
        }
      }
      if (probe === controller) { probe = undefined; start.disabled = false; controls(); }
      void refresh();
    }
  };
  picker.onchange = () => { result.textContent = ''; };
  window.addEventListener('pagehide', () => probe?.abort());
  return {acquire, setActive(value) { active = value; if (active) probe?.abort(); controls(); }};
}
