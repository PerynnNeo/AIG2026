import {cameraLabel, listCameras, laptopCameraKey, laptopCameraSource, PC_DEFAULT_CAMERA} from "./webcam.js";
import {parseLaptopCameraLink} from "./laptop-camera-link.js";

export function bindCameraPicker(select, defaultLabel = "System default camera") {
  const host = document.querySelector("[data-laptop-camera]");
  const settings = host && createLaptopSettings(host, select, changeSource);
  let version = 0;
  function changeSource() {
    select.value = "";
    void refresh();
    select.dispatchEvent(new Event("change", {bubbles:true}));
  }
  async function refresh() {
    settings?.refresh();
    const token = ++version;
    try {
      const devices = await listCameras();
      if (token !== version) return;
      const selected = select.value;
      const laptop = laptopCameraSource() !== undefined;
      const options = [new Option(laptop ? "Laptop webcam" : defaultLabel, "")];
      if (laptop) options.push(new Option("This PC’s default camera", PC_DEFAULT_CAMERA));
      devices.forEach((device,index) => {
        if (device.deviceId && !options.some(option => option.value === device.deviceId))
          options.push(new Option(cameraLabel(device,index),device.deviceId));
      });
      if (selected && selected !== PC_DEFAULT_CAMERA && !options.some(option => option.value === selected))
        options.push(new Option("Selected camera unavailable", selected));
      select.replaceChildren(...options);
      select.value = options.some(option => option.value === selected) ? selected : "";
    } catch { /* Camera startup can still proceed when device discovery is unavailable. */ }
  }
  navigator.mediaDevices?.addEventListener?.("devicechange",refresh);
  window.addEventListener("storage", event => {
    if (event.key === laptopCameraKey() || event.key === null) void refresh();
  });
  void refresh();
  return refresh;
}

function createLaptopSettings(host, select, changeSource) {
  host.innerHTML = `<details class="laptop-camera"><summary>Connect laptop webcam</summary>
    <p>On the laptop, run <strong>Start-Camera.cmd</strong> and choose <strong>1</strong>. Keep it open on the same private network as this PC.</p>
    <label>Laptop webcam link<input type="password" autocomplete="off" spellcheck="false" placeholder="Paste the full /stream.mjpg link"></label>
    <button type="button" class="outline use-laptop">Use laptop webcam</button>
    <button type="button" class="text forget-laptop">Forget link</button>
    <button type="button" class="text default-laptop">Use configured laptop webcam</button>
    <p role="status"></p></details>`;
  const input = host.querySelector("input");
  const use = host.querySelector(".use-laptop");
  const forget = host.querySelector(".forget-laptop");
  const restore = host.querySelector(".default-laptop");
  const status = host.querySelector("[role=status]");
  let previousKey;
  function refresh() {
    const key = laptopCameraKey();
    host.hidden = !key;
    if (key !== previousKey) {
      previousKey = key;
      status.textContent = "";
      input.value = "";
    }
    const source = laptopCameraSource();
    forget.hidden = source === undefined;
    forget.textContent = source === null ? "Use PC camera" : "Forget link";
    restore.hidden = !globalThis.rentakAccount?.configuredLaptopCamera || source === null;
  }
  function save(choice) {
    const key = laptopCameraKey();
    if (!key || select.disabled) return;
    const link = input.value.trim();
    if (choice === "link" && !parseLaptopCameraLink(link)) {
      status.textContent = "Paste the full Wi-Fi or Ethernet link printed by the laptop, including /stream.mjpg.";
      input.focus();
      return;
    }
    try {
      if (choice === "link") localStorage.setItem(key, link);
      else if (choice === "pc" && globalThis.rentakAccount.configuredLaptopCamera) localStorage.setItem(key, PC_DEFAULT_CAMERA);
      else localStorage.removeItem(key);
    } catch {
      status.textContent = "Allow site storage in this browser to save the laptop webcam setting.";
      return;
    }
    input.value = "";
    changeSource();
    status.textContent = choice === "pc" ? "This PC’s camera is selected." :
      "Laptop webcam selected for this account. Paste a fresh link here after restarting the laptop helper.";
  }
  use.onclick = () => save("link");
  forget.onclick = () => save("pc");
  restore.onclick = () => save("configured");
  input.onkeydown = event => {
    if (event.key === "Enter") { event.preventDefault(); save("link"); }
  };
  function syncDisabled() { input.disabled = use.disabled = forget.disabled = restore.disabled = select.disabled; }
  new MutationObserver(syncDisabled).observe(select, {attributes:true, attributeFilter:["disabled"]});
  syncDisabled();
  return {refresh};
}
