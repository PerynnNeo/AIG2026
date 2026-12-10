import {accountHeaders} from './account-api.js';
const el = id => document.getElementById(id);

async function request(path, options = {}) {
  const response = await fetch('/api/voice/' + path, { ...options, headers:accountHeaders(options.headers), credentials:'same-origin', cache:'no-store' });
  if (!(response.headers.get('content-type') || '').includes('application/json')) throw Error('The Rentak voice server is unavailable. Choose a local voice.');
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'The online voice service could not complete this request.');
  return data;
}

export function bindCloudVoice(output) {
  let status, busy = false, deletionConfirmed = false;
  const field = el('cloud-status');
  function updateForm() {
    el('create-clone').disabled = busy || !status?.configured || !el('clone-consent').checked ||
      !el('clone-sample').files.length || !el('clone-name').value.trim() || status?.source === 'clone';
    el('refresh-cloud').disabled = busy;
    el('delete-clone').disabled = busy;
    el('delete-clone').hidden = !status?.canDelete;
    el('verify-cloud').hidden = !status?.requiresVerification;
  }
  function resetForm() { el('clone-sample').value = ''; el('clone-name').value = ''; el('clone-consent').checked = false; }
  function describe(state, invalidate) {
    const changedVoice = status && (status.source !== state.source || status.name !== state.name);
    status = state;
    output.setCloudReady(Boolean(state.ready && !state.requiresVerification), invalidate || changedVoice);
    field.textContent = !state.configured ? 'Add ELEVENLABS_API_KEY to the AIG2026 .env file, save it, then select Check status.' :
      state.requiresVerification ? 'Verification is required before this voice can speak.' :
      state.ready ? (state.name || (state.source === 'configured' ? 'Configured ElevenLabs voice' : 'Personal cloud voice')) + ' is ready.' :
      'Connected. Upload a permitted sample to create a voice.';
  }
  async function operate(action, invalidate = false) {
    if (busy) return;
    busy = true; updateForm();
    try { describe(await action(), invalidate); }
    catch (error) {
      status = undefined; output.setCloudReady(false);
      field.textContent = error.message || 'The online voice service is unavailable.';
    }
    finally { busy = false; deletionConfirmed = false; el('delete-clone').textContent = 'Delete cloud clone'; updateForm(); }
  }
  let checking;
  const refresh = () => {
    if (!checking) checking = operate(() => request('status')).finally(() => { checking = null; });
    return checking;
  };
  el('refresh-cloud').onclick = refresh;
  for (const key of ['clone-consent','clone-sample','clone-name']) el(key).addEventListener('input',updateForm);
  el('create-clone').onclick = () => {
    const file = el('clone-sample').files[0], name = el('clone-name').value.trim();
    if (busy || !file || !name || !el('clone-consent').checked) return;
    const data = new FormData();
    data.set('sample',file); data.set('name',name); data.set('consent','true');
    field.textContent = 'Uploading your recording and creating the voice…';
    void operate(async () => {
      const result = await request('clone',{method:'POST',body:data});
      resetForm(); return result;
    },true);
  };
  el('delete-clone').onclick = () => {
    if (!status?.canDelete || busy) return;
    if (!deletionConfirmed) { deletionConfirmed = true; el('delete-clone').textContent = 'Confirm permanent deletion'; return; }
    output.setCloudReady(false,true);
    void operate(() => request('clone',{method:'DELETE'}),true);
  };
  function disconnect() {
    resetForm(); status = undefined; deletionConfirmed = false;
    field.textContent = ''; output.setCloudReady(false,true); updateForm();
  }
  updateForm();
  return {refresh,disconnect};
}
