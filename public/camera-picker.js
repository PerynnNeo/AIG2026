import {cameraLabel,listCameras} from "./webcam.js";

export function bindCameraPicker(select) {
  let version = 0;
  async function refresh() {
    const token = ++version;
    try {
      const devices = await listCameras();
      if (token !== version) return;
      const selected = select.value;
      const options = [new Option("System default camera","")];
      devices.forEach((device,index) => {
        if (device.deviceId && !options.some(option=>option.value===device.deviceId))
          options.push(new Option(cameraLabel(device,index),device.deviceId));
      });
      if (selected && !options.some(option=>option.value===selected))
        options.push(new Option("Selected camera unavailable", selected));
      select.replaceChildren(...options); select.value = selected;
    } catch { /* System default still works when the browser withholds its device list. */ }
  }
  navigator.mediaDevices?.addEventListener?.("devicechange",refresh);
  void refresh();
  return refresh;
}
