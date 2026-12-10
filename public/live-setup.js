import { requestVoiceProfile } from './cloud-audio.js';
const el = id => document.getElementById(id);
function referenceStore(mode, action) {
  return new Promise((resolve, reject) => {
    let open;
    try { open = indexedDB.open(rentakStorageKey("silent-speech-live-profile"), 1); }
    catch (error) { reject(error); return; }
    open.onupgradeneeded = () => open.result.createObjectStore("settings");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      let tx, result;
      try {
        tx = db.transaction("settings", mode);
        const request = action(tx.objectStore("settings"));
        request.onsuccess = () => { result = request.result; };
      } catch (e) { db.close(); reject(e); return; }
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error || Error("Browser storage unavailable.")); };
    };
  });
}
export function bindVoiceSetup(output) {
  const note = (text, isError=false) => {
    el("voice-note").textContent = text;
    el("voice-note").classList.toggle("error", isError);
  };
  const route = (text, isError=false) => {
    el("route-note").textContent = text;
    el("route-note").classList.toggle("error", isError);
  };
  let liveFile=null, selection=0, previewing=false, activating=false, picking=false;
  let manuallySelected = false;
  let loadingPreference = Boolean(globalThis.rentakAccount?.id);
  function render(s=output.getState()) {
    el("voice-provider").value = s.provider;
    el("local-settings").hidden = s.provider !== "local";
    el("device-settings").hidden = s.provider !== "device";
    el("cloud-option").disabled = !s.cloudReady;
    el("room-route").hidden = !s.audienceOpen;
    el("call-route").textContent = s.audienceOpen ? "Focus Audience tab" : "Open call tab";
    if (s.audienceOpen) route(s.audienceArmed ? "Audience tab connected and ready for audio." : "In the Audience tab, select Enable audio.");

    el("voice-toggle").setAttribute("aria-pressed",String(s.enabled));
    el("voice-toggle").disabled = loadingPreference;
    el("voice-mode").textContent=s.enabled?"Stop voice":"Enable voice";
    el("enable").textContent=s.enabled?"Turn off automatic voice":"Enable automatic voice";
    el("enable").disabled=loadingPreference||!s.providerReady||(s.provider==='local'&&picking)||(activating&&!s.enabled);
    el("test-voice").disabled=loadingPreference||!s.providerReady||(s.provider==='local'&&picking)||previewing||activating;
    el("remember").disabled=!s.hasReference||picking;
    el("forget").hidden=!s.hasReference;
    el("ref").disabled=!el("voice-consent").checked||picking;
    el("ref-info").textContent=s.hasReference?s.referenceName+" · "+s.referenceSeconds.toFixed(1)+" seconds":"No recording selected.";
    el("pick-output").hidden=!s.canPromptOutput;
    el("sink").disabled=!s.canChooseOutput || s.audienceOpen || s.provider === 'device';
    el("pick-output").hidden ||= s.audienceOpen || s.provider === 'device';
  }
  async function fillOutputs() {
    try {
      const available=await output.listOutputs();
      const select=el("sink");select.replaceChildren();
      for(const item of available){
        const opt=document.createElement("option");opt.value=item.id;opt.textContent=item.label;select.append(opt);
      }
      select.value=output.getState().outputId;
      render();
    }catch(e){route(e.message,true);}
  }
  function open() {
    if(!el("settings").open)el("settings").showModal();
    fillOutputs();
  }
  async function toggle(){
    const before=output.getState();
    if(before.enabled){output.stop();note("Automatic voice is off.");return;}
    if(!before.providerReady){open();note("Choose an available voice before enabling automatic speech.");return;}
    if(activating)return;
    activating=true;render();
    try {
      await output.setEnabled(true);
      note(before.provider === "local" ? "Preparing the personal voice on this device." : "Enabling the selected voice.");
      if(before.provider === "local" && !output.getState().prepared)await output.prepareVoice();
      if(output.getState().enabled)note("Voice ready. Released words will play automatically.");
    }catch(e){
      if(e.name!=="AbortError"){output.stop();note(e.message,true);}
    }finally{activating=false;render();}
  }
  async function forget(){
    selection++;picking=false;liveFile=null;el("ref").value="";el("remember").checked=false;
    output.clearReference();render();
    try{await referenceStore("readwrite",s=>s.delete("voice"));note("Voice removed from this session and this device.");}
    catch{note("Current voice cleared. This browser could not update its saved recording.",true);}
  }
  function refreshDevices() {
    const select = el("device-speaker"), current = output.getState().deviceVoice;
    const voices = (window.speechSynthesis?.getVoices() || []).filter(v=>v.localService);
    select.replaceChildren();
    if (!voices.length) select.add(new Option("No installed voices available", ""));
    for (const voice of voices) select.add(new Option(voice.name + " · " + voice.lang, voice.voiceURI));
    const chosen = voices.find(v=>v.voiceURI===current) || voices.find(v=>v.lang.startsWith("en")) || voices[0];
    if (chosen) select.value = chosen.voiceURI;
    render();
  }
  el("voice-provider").onchange = event => {
    const provider = event.target.value;
    manuallySelected = true;
    output.selectProvider(provider);
    if (provider === "device") refreshDevices();
    note("Preview the selected voice or enable automatic speech.");
  };
  el("device-speaker").onchange = event => output.setDeviceVoice(event.target.value);
  window.speechSynthesis?.addEventListener?.("voiceschanged",refreshDevices);
  function callTab() {
    try { output.openAudience(); }
    catch(error) { route(error.message,true); note(error.message,true); }
  }
  el("call-audience").onclick = el("call-route").onclick = callTab;
  el("room-route").onclick = () => { output.useRoom(); route("Audio routed to this device. Enable the voice to resume."); };
  el("setup").onclick=open;
  el("voice-toggle").onclick=toggle;el("enable").onclick=toggle;
  el("voice-consent").onchange=()=>{if(!el("voice-consent").checked)void forget();else render();};
  el("forget").onclick=()=>{el("voice-consent").checked=false;void forget();};
  el("ref").onchange=async event=>{
    const file=event.target.files[0];event.target.value="";if(!file||!el("voice-consent").checked)return;
    const token=++selection;
    const remember=el("remember").checked;
    picking=true;render();
    try{
      const prepared = await output.setReference(file);
      if(token!==selection)return;
      liveFile=prepared.recording;
      if(remember)await referenceStore("readwrite",s=>s.put({format:"pcm24k-v1",audio:liveFile},"voice"));
      note("Recording ready. Test your voice or enable automatic speech.");
    }catch(e){if(token===selection&&e.name!=="AbortError")note(e.message,true);}
    finally{if(token===selection){picking=false;render();}}
  };
  el("remember").onchange=async event=>{
    const wanted=event.target.checked;
    try{
      if(wanted&&liveFile)await referenceStore("readwrite",s=>s.put({format:"pcm24k-v1",audio:liveFile},"voice"));
      else await referenceStore("readwrite",s=>s.delete("voice"));
      note(wanted?"Recording saved in this browser for later sessions.":"This browser will forget the recording after this session.");
    }catch{el("remember").checked=!wanted;note("The browser could not change the saved recording.",true);}
  };
  el("test-voice").onclick=async()=>{
    if(previewing)return;previewing=true;render();
    try{await output.testVoice();note("Voice preview played on this device.");}
    catch(e){if(e.name!=="AbortError")note(e.message,true);}
    finally{previewing=false;render();}
  };
  el("tone").onclick=async()=>{
    try{await output.testTone();route("Test tone played. Ask a listener to confirm the meeting receives it.");}
    catch(e){route(e.message,true);}
  };
  el("sink").onchange=async event=>{
    try{await output.chooseOutput(event.target.value);route("Output selected. Play a test tone to check it.");}
    catch(e){route(e.message,true);}
    await fillOutputs();
  };
  el("pick-output").onclick=async()=>{
    try{await output.requestOutput();await fillOutputs();route("Output selected. Play a test tone to check it.");}
    catch(e){route(e.message,true);}
  };
  (async()=>{
    const token=selection;
    try{
      const saved=await referenceStore("readonly",s=>s.get("voice"));
      const legacy = saved instanceof Blob;
      const audio = legacy ? saved : saved?.format === "pcm24k-v1" ? saved.audio : null;
      if(!(audio instanceof Blob)||token!==selection||el("ref").files.length)return;
      picking=true;render();
      const prepared = await output.setReference(audio);
      if(token!==selection)return;
      liveFile=prepared.recording;
      if(legacy) await referenceStore("readwrite",s=>s.put({format:"pcm24k-v1",audio:liveFile},"voice"));
      if(token!==selection)return;
      el("voice-consent").checked=true;el("remember").checked=true;note("Your locally saved voice is ready to enable.");
    }catch(e){if(token===selection&&picking)note("The saved recording could not be restored. Choose it again.",true);}
    finally{if(token===selection){picking=false;render();}}
  })();
  output.selectProvider('device');
  refreshDevices();
  if (loadingPreference) {
    void requestVoiceProfile('status', {signal:AbortSignal.timeout(5000)}).then(profile => {
      const confirmed = profile.source === 'clone' && profile.confirmed;
      output.setCloudReady(profile.ready && (confirmed || profile.source === 'configured'), false, confirmed ? profile.revision : undefined);
      if (confirmed && profile.ready && !manuallySelected && !output.getState().enabled) output.selectProvider('cloud');
    }).catch(() => { /* Default synthetic speech is available without the cloud service. */ })
      .finally(() => { loadingPreference = false; render(); });
  }
  if (location.hash === "#voice-setup") open();
  window.addEventListener("hashchange", () => { if (location.hash === "#voice-setup") open(); });
  return {open,render,note};
}

