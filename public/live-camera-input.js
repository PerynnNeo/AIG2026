import {openWebcam, listCameras, cameraLabel} from './webcam.js';
import {startCameraPreview} from './camera-preview.js';

export function bindLiveCamera() {
  const picker = document.getElementById('camera-input');
  const test = document.getElementById('camera-test');
  const result = document.getElementById('camera-result');
  const start = document.getElementById('start');
  const stop = document.getElementById('stop');
  const video = document.getElementById('cam');
  let probe;
  let active = false;
  let listing = 0;
  async function refresh() {
    const request = ++listing;
    try {
      const devices = await listCameras();
      if (request !== listing) return;
      const selected = picker.value;
      picker.replaceChildren(new Option('Automatic', ''));
      devices.forEach((device, i) => {
        if (device.deviceId) picker.add(new Option(cameraLabel(device, i), device.deviceId));
      });
      if (Array.from(picker.options).some(option => option.value === selected)) picker.value = selected;
    } catch { /* Automatic selection also works before device labels are available. */ }
  }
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
    result.textContent = 'Opening the selected camera…';
    try {
      stream = await acquire({signal:controller.signal, onStatus:text => { result.textContent = text; }});
      await startCameraPreview(video, stream, {signal:controller.signal});
      const name = stream.getVideoTracks()[0]?.label || 'Camera';
      result.textContent = name + ' delivered video at ' + video.videoWidth + ' × ' + video.videoHeight + '. Camera test complete.';
    } catch (error) {
      result.textContent = controller.signal.aborted ? 'Camera test cancelled.' : error.message;
    } finally {
      stream?.getTracks().forEach(track => track.stop());
      if (video.srcObject === stream) { video.pause(); video.srcObject = null; }
      if (probe === controller) { probe = undefined; start.disabled = false; controls(); }
      void refresh();
    }
  };
  picker.onchange = () => { result.textContent = ''; };
  navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
  window.addEventListener('pagehide', () => probe?.abort());
  void refresh();
  return {acquire, setActive(value) { active = value; controls(); }};
}
