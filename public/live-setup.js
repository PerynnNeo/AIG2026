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
export function bindVoiceSetup(output,{onMute=()=>{}}={}) {
  const note = (text, isError=false) => {
    el("voice-note").textContent = text;
    el("voice-note").classList.toggle("error", isError);
  };
  const route = (text, isError=false) => {
    el("route-note").textContent = text;
    el("route-note").classList.toggle("error", isError);
  };
  let liveFile=null, loadingReference=null, selection=0, previewing=false, activating=false, picking=false;
  const choiceKey=rentakStorageKey("silent-speech.live.voice-choice.v1");
  let choice=null, expectedCloudSource=null;
  try {
    const saved=localStorage.getItem(choiceKey);
    if (saved === "cloud-clone" || saved === "cloud-configured") {
      choice = "cloud";
      expectedCloudSource = saved.slice("cloud-".length);
    } else if(["local","device","cloud","captions"].includes(saved))choice=saved;
  } catch { /* The choice still applies in this tab. */ }
  let sessionActive=false, ownsVoice=false, starting=false, waitingForDevice=false, startVersion=0;
  let statusCheck, confirmedClone = false, loadingDefault = !choice;
  function checkCloud() {
    if (statusCheck) return statusCheck;
    statusCheck = requestVoiceProfile('status', {signal:AbortSignal.timeout(5000)}).then(profile => {
      const expected = !expectedCloudSource || expectedCloudSource === profile.source;
      confirmedClone = expected && profile.source === 'clone' && profile.confirmed === true && Boolean(profile.revision) && profile.ready;
      const ready = confirmedClone || (expected && profile.source === 'configured' && profile.ready);
      if (choice === 'cloud' && ready && !expectedCloudSource) rememberChoice('cloud',profile.source);
      output.setCloudReady(ready, false,
        confirmedClone ? profile.revision : undefined);
    }).catch(() => {
      confirmedClone = false;
      output.setCloudReady(false);
    }).finally(() => { statusCheck = undefined; });
    return statusCheck;
  }
  function rememberChoice(provider, source=null){
    choice=provider;
    expectedCloudSource=source;
    try{localStorage.setItem(choiceKey,source ? 'cloud-'+source : provider);}catch{ /* Storage can be disabled. */ }
  }
  function liveVoiceStatus(message=""){
    const field=el("live-voice-status");
    if(field){field.textContent=message;field.hidden=!message;}
  }
  function cancelStart(discardPending=false){
    startVersion++;
    starting=false;
    waitingForDevice=false;
    if(discardPending)onMute();
  }
  function render(s=output.getState()) {
    const shown=choice==="captions"?"captions":s.provider;
    el("voice-provider").value = shown;
    el("local-settings").hidden = shown !== "local";
    el("device-settings").hidden = shown !== "device";
    el("room-route").hidden = !s.audienceOpen;
    el("call-route").textContent = s.audienceOpen ? "Focus Audience tab" : "Open call tab";
    if (s.audienceOpen) route(s.audienceArmed ? "Audience tab connected and ready for audio." : "In the Audience tab, select Enable audio.");

    el("voice-toggle").setAttribute("aria-pressed",String(s.enabled));
    el("voice-toggle").disabled=loadingDefault&&!choice&&!starting;
    el("voice-mode").textContent=s.enabled?"Stop voice":starting?"Mute voice startup":"Enable voice";
    el("enable").textContent=s.enabled||starting?"Turn off automatic voice":"Enable automatic voice";
    el("enable").disabled=!starting&&((loadingDefault&&!choice)||!s.providerReady||picking||(activating&&!s.enabled));
    el("test-voice").disabled=shown==="captions"||!s.providerReady||picking||previewing||activating;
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
  async function enableReadyVoice(){
    await output.setEnabled(true);
    if(output.getState().provider==="local" && !output.getState().prepared)await output.prepareVoice();
    if(output.getState().enabled)note("Voice ready. Released words will play automatically.");
  }
  async function enableForSession(version){
    if(version!==startVersion || !starting)return;
    waitingForDevice=false;
    try{
      await enableReadyVoice();
      if(version===startVersion)liveVoiceStatus();
    }catch(error){
      if(version===startVersion && error.name!=="AbortError"){
        output.stop();note(error.message,true);liveVoiceStatus(error.message);
      }
      if(version===startVersion)onMute();
    }finally{if(version===startVersion){starting=false;render();}}
  }
  async function startSession(){
    cancelStart(starting);
    sessionActive=true;
    const before=output.getState();
    if(choice==="captions" || before.enabled)return;
    const version=startVersion;
    ownsVoice=true;starting=true;render();
    try{
      // Begin unlocking audio in the Start button's user gesture. A saved
      // recording, the device voice list or a cloud status may arrive later.
      await Promise.all([before.audienceOpen?undefined:output.arm(),restoreRecording,loadingReference,
        choice==="cloud" ? checkCloud() : !choice ? statusCheck : undefined]);
      if(version!==startVersion)return;
      const provider=choice || (confirmedClone?"cloud":output.getState().hasReference?"local":"device");
      output.selectProvider(provider);
      if(!output.getState().providerReady){
        if(provider==="device" && window.speechSynthesis){
          waitingForDevice=true;
          liveVoiceStatus("Waiting for an installed voice. Captions are available.");
        }else{
          starting=false;
          onMute();
          liveVoiceStatus("The selected voice is unavailable. Use captions or choose a voice in setup.");
        }
        render();return;
      }
      await enableForSession(version);
    }catch(error){
      if(version!==startVersion)return;
      starting=false;onMute();render();
      if(error.name!=="AbortError"){liveVoiceStatus(error.message);note(error.message,true);}
    }
  }
  function endSession({drain=false}={}){
    sessionActive=false;
    // EOF can arrive before the installed voices are discovered. Let an
    // authorized startup finish so its already sealed audio can drain.
    if(drain && starting)return;
    cancelStart(!drain);
    if(ownsVoice && !drain)output.stop();
    ownsVoice=false;liveVoiceStatus();render();
  }
  async function toggle(){
    const before=output.getState();
    if(before.enabled||starting){
      cancelStart(true);rememberChoice("captions");output.stop();render();
      liveVoiceStatus();note("Automatic voice is off.");return;
    }
    if(choice==="captions"){
      const provider=before.provider==="local"&&!before.hasReference?"device":before.provider;
      rememberChoice(provider);output.selectProvider(provider);
    }
    if(!output.getState().providerReady){open();note("Choose an available voice before enabling automatic speech.");return;}
    if(activating)return;
    activating=true;render();
    try {
      await enableReadyVoice();liveVoiceStatus();
    }catch(e){
      if(e.name!=="AbortError"){output.stop();note(e.message,true);}
    }finally{activating=false;render();}
  }
  async function forget(){
    if(output.getState().provider==="local")cancelStart(true);
    selection++;picking=false;loadingReference=null;liveFile=null;el("ref").value="";el("remember").checked=false;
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
    if(waitingForDevice && chosen && output.getState().provider==="device")void enableForSession(startVersion);
  }
  el("voice-provider").onchange = async event => {
    const provider = event.target.value;
    cancelStart(true);rememberChoice(provider);liveVoiceStatus();
    if(provider==="captions"){output.stop();render();note("Captions only.");return;}
    output.selectProvider(provider);
    if (provider === "device") refreshDevices();
    if(sessionActive){void startSession();return;}
    if(provider==="cloud")await checkCloud();
    note("Preview the selected voice or enable automatic speech.");
  };
  el("device-speaker").onchange = event => {
    output.setDeviceVoice(event.target.value);
    if(sessionActive && choice!=="captions")void startSession();
  };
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
    rememberChoice("local");
    const remember=el("remember").checked;
    picking=true;render();
    try{
      loadingReference=output.setReference(file);
      const prepared = await loadingReference;
      if(token!==selection)return;
      liveFile=prepared.recording;
      if(remember)await referenceStore("readwrite",s=>s.put({format:"pcm24k-v1",audio:liveFile},"voice"));
      note("Recording ready. Test your voice or enable automatic speech.");
    }catch(e){if(token===selection&&e.name!=="AbortError")note(e.message,true);}
    finally{
      if(token===selection){
        loadingReference=null;picking=false;render();
        if(sessionActive&&choice==="local"&&!starting&&output.getState().providerReady)void startSession();
      }
    }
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
  const restoreRecording=(async()=>{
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
  output.selectProvider(choice && choice!=="captions" ? choice : "device");
  const preference = globalThis.rentakAccount?.id && (!choice || choice==="cloud") ? checkCloud() : null;
  void Promise.all([restoreRecording, preference]).then(() => {
    loadingDefault=false;
    if(!choice && !sessionActive && !activating && !output.getState().enabled)
      output.selectProvider(confirmedClone ? "cloud" : output.getState().hasReference ? "local" : "device");
    render();
  });
  refreshDevices();
  render();
  if (location.hash === "#voice-setup") open();
  window.addEventListener("hashchange", () => { if (location.hash === "#voice-setup") open(); });
  return {open,render,note,startSession,endSession,awaitingVoice:()=>starting&&!output.getState().enabled};
}

