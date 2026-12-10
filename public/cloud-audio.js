import {accountHeaders} from './account-api.js';
export async function requestVoiceProfile(path = 'status', options = {}) {
  const response = await fetch('/api/voice/' + path, {
    ...options, headers:accountHeaders(options.headers), credentials:'same-origin', cache:'no-store'
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Error(data?.error || 'Could not reach the Rentak voice server.');
  return data;
}

export async function requestCloudAudio(text, signal, selection = {selectedOnly:true}) {
  // The server checks the account and selected voice before forwarding each speech request.
  const response = await fetch("/api/voice/speak", {
    method:"POST", headers:accountHeaders({"Content-Type":"application/json"}),
    body:JSON.stringify({text, ...selection}), signal
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    throw Error(failure.error || "ElevenLabs could not generate this message.");
  }
  if (!response.headers.get("content-type")?.startsWith("audio/")) throw Error("The voice server returned no audio.");
  const audio = await response.blob();
  if (!audio.size) throw Error("Received an empty voice recording.");
  return audio;
}
