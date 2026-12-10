import {setupDestination} from './onboarding-destination.js';
import {requestCloudAudio, requestVoiceProfile} from './cloud-audio.js';

const el = id => document.getElementById(id);
const audio = el('sample-audio');
const form = el('clone-form');
const destination = setupDestination(new URLSearchParams(location.search).get('next'), globalThis.rentakAccount?.mode);
const sampleText = 'Hello, this is what I sound like when I use asecondvoice.';
let profile, previewUrl, listened = false, busy = false, deleting = false;

el('continue-without-clone').href = destination;

function continueWith(provider) {
  try {
    localStorage.setItem(rentakStorageKey('silent-speech.live.voice-choice.v1'), provider);
  } catch { /* The account's confirmed clone is also available through the server. */ }
  location.assign(destination);
}

function message(text, error = false) {
  const status = el('cloud-status');
  status.textContent = text;
  status.classList.toggle('error', error);
}
function render() {
  const ready = profile?.source === 'clone' && profile.ready;
  form.hidden = !profile?.configured || profile.source === 'clone';
  el('clone-actions').hidden = profile?.source !== 'clone';
  el('verify-cloud').hidden = !profile?.requiresVerification;
  el('preview').hidden = !ready;
  audio.hidden = !previewUrl;
  el('listen-instructions').hidden = !previewUrl || listened || profile?.confirmed;
  el('create-clone').disabled = busy || !el('clone-consent').checked || !el('clone-sample').files.length || !el('clone-name').value.trim();
  el('confirm-voice').disabled = busy || deleting || !ready || !(listened || profile.confirmed);
  el('confirm-voice').textContent = profile?.confirmed ? 'Continue with personal voice' : 'Confirm and continue';
  el('delete-clone').textContent = deleting ? 'Confirm permanent deletion' : 'Delete voice to try another recording';
  el('delete-clone').disabled = busy || !profile?.configured;
  el('keep-clone').hidden = !deleting;
  el('use-default').hidden = !profile?.confirmed;
  for (const id of ['refresh-cloud','use-default','generate-preview','keep-clone','clone-consent','clone-sample','clone-name']) el(id).disabled = busy;
}
function clearPreview() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  audio.removeAttribute('src');
  audio.load();
  listened = false;
}
function updateProfile(state) {
  if (state.revision !== profile?.revision && previewUrl) clearPreview();
  profile = state;
  if (!state.configured) message('Online voice cloning is unavailable. You can skip this step.');
  else if (state.requiresVerification) message('ElevenLabs requires verification for this voice.');
  else if (state.confirmed) message(`${state.name} is your selected voice.`);
  else if (state.source === 'clone') message(`${state.name} has been created and is ready to preview.`);
  else message('Choose a recording to create your personal voice.');
}
async function operate(action) {
  if (busy) return;
  busy = true;
  deleting = false;
  render();
  try { await action(); }
  catch (error) { message(error.message || 'Voice setup could not complete this request.', true); }
  finally { busy = false; render(); }
}
async function generatePreview() {
  clearPreview();
  render();
  message('Generating an audio sample in your personal voice.');
  const clip = await requestCloudAudio(sampleText, undefined, {revision: profile.revision});
  previewUrl = URL.createObjectURL(clip);
  audio.src = previewUrl;
  message('Your sample is ready to play.');
}
const refresh = () => operate(async () => {
  updateProfile(await requestVoiceProfile());
});

form.addEventListener('input', render);
form.addEventListener('submit', event => {
  event.preventDefault();
  const data = new FormData();
  data.set('sample', el('clone-sample').files[0]);
  data.set('name', el('clone-name').value.trim());
  data.set('consent', String(el('clone-consent').checked));
  void operate(async () => {
    message('Uploading your recording and creating the voice.');
    updateProfile(await requestVoiceProfile('clone', {method:'POST', body:data}));
    form.reset();
    if (profile.ready) await generatePreview();
  });
});
audio.addEventListener('ended', () => { listened = true; render(); });
audio.addEventListener('error', () => {
  if (previewUrl) message('This sample could not play. Generate another preview and try again.', true);
});
el('generate-preview').onclick = () => void operate(generatePreview);
el('refresh-cloud').onclick = refresh;
el('confirm-voice').onclick = () => void operate(async () => {
  await requestVoiceProfile('selection', {method:'POST', body:profile.revision});
  continueWith('cloud-clone');
});
el('use-default').onclick = () => void operate(async () => {
  if (profile?.confirmed) await requestVoiceProfile('selection', {method:'DELETE', body:profile.revision});
  continueWith('device');
});
el('delete-clone').onclick = () => {
  if (!deleting) {
    deleting = true;
    message('Delete this clone from your ElevenLabs account and start over?');
    render();
    return;
  }
  void operate(async () => updateProfile(await requestVoiceProfile('clone', {method:'DELETE', body:profile.revision})))
    .then(() => el(form.hidden ? 'delete-clone' : 'clone-name').focus());
};
el('keep-clone').onclick = () => { deleting = false; updateProfile(profile); render(); el('delete-clone').focus(); };
window.addEventListener('pagehide', () => { if (previewUrl) clearPreview(); });
void refresh();
