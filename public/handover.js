import {accountHeaders} from './account-api.js';
const KEY = rentakStorageKey("rentak.handover.v1");
const loanKey = rentakStorageKey("silent-speech.wireframe.loan.v1");
const initialHandover = localStorage.getItem(KEY);
const PERSONAL_KEYS = [
  "silent-speech.wireframe.personal.v1", "silent-speech.wireframe.observed.v1",
  "silent-speech.recognition.v2", "silent-speech.live.examples.v1", "silent-speech.live.learn.v1",
  "silent-speech.personal.v1", "silent-speech.live.voice-choice.v1", "rentak.laptop-camera.v1"
];
function leavePersonalSession() {
  window.speechSynthesis?.cancel();
  sessionStorage.removeItem(loanKey);
  location.replace("handover.html?cleared");
}
window.addEventListener("storage", event => {
  if (event.key === KEY && event.newValue) leavePersonalSession();
});
window.addEventListener("pageshow", event => {
  if (event.persisted && localStorage.getItem(KEY) !== initialHandover) leavePersonalSession();
});
function clearRememberedVoice() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(rentakStorageKey("silent-speech-live-profile"));
    request.onsuccess = resolve;
    request.onblocked = () => reject(Error("Close other Rentak tabs and retry to remove the saved voice."));
    request.onerror = () => reject(request.error || Error("Could not remove the saved voice."));
  });
}
async function removeCloudVoice() {
  const reply = await fetch("/api/voice/status", {headers:accountHeaders(), cache:"no-store"});
  if (!reply.ok) throw Error("The local voice server is unavailable. Retry before handing the device over.");
  const profile = await reply.json();
  if (profile.source === "clone") {
    const response = await fetch("/api/voice/clone", {method:"DELETE", headers:accountHeaders()});
    if (!response.ok) throw Error("ElevenLabs could not confirm clone deletion. Reconnect and retry.");
  }
}
if (document.getElementById("handover-confirm") && sessionStorage.getItem(loanKey) === "true") {
  location.replace("communication.html#speak");
} else if (document.getElementById("handover-confirm")) {
  const clear = document.getElementById("handover-confirm");
  const check = document.getElementById("handover-check");
  const message = document.getElementById("handover-status");
  check.onchange = () => { clear.disabled = !check.checked; };
  clear.onclick = async () => {
    if (!check.checked || clear.disabled) return;
    clear.disabled = true;
    check.disabled = true;
    try {
      message.textContent = "Ending other Rentak tabs and removing personal data…";
      localStorage.setItem(KEY, crypto.randomUUID());
      await removeCloudVoice();
      for (const key of PERSONAL_KEYS) localStorage.removeItem(rentakStorageKey(key));
      sessionStorage.removeItem(loanKey);
      await clearRememberedVoice();
      if(globalThis.rentakAccount){
        const cleared=await fetch("/api/account/calibration",{method:"DELETE",headers:accountHeaders()});
        if(!cleared.ok)throw Error("Could not clear the account’s reading examples.");
        const ended=await fetch("/api/account/logout",{method:"POST",headers:accountHeaders()});
        if(!ended.ok)throw Error("Reading examples cleared. Sign out before handing over this device.");
        localStorage.setItem("rentak.account.changed.v1",crypto.randomUUID());
        location.replace("onboarding.html");
        return;
      }
      check.checked = false;
      message.textContent = "Handover complete. Create a fresh loan session in Clinic setup.";
    } catch (error) {
      message.textContent = error.message + " Reset is incomplete.";
      clear.disabled = !check.checked;
    } finally { check.disabled = false; }
  };
  if (location.search === "?cleared") message.textContent = "This session closed because a handover was started in another tab.";
}
