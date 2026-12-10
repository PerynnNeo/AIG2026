import {accountHeaders} from './account-api.js';
export async function requestVoiceProfile(path = 'status', options = {}) {
  const response = await fetch('/api/voice/' + path, {
    ...options, headers:accountHeaders(options.headers), credentials:'same-origin', cache:'no-store'
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Error(data?.error || 'Could not reach the Rentak voice server.');
  return data;
}

export async function requestCloudAudio(text, signal, {revision, confirmedOnly} = {}) {
  const profile = await requestVoiceProfile('status', {signal});
  if (profile.requiresVerification) throw Error("Verify this clone with ElevenLabs before using it.");
  if (!profile.ready) throw Error("Set up an ElevenLabs voice on the Voice setup page first.");
  if ((revision && profile.revision !== revision) || (confirmedOnly && !profile.confirmed)) {
    throw Error('Your voice selection changed. Reopen Voice setup to review it.');
  }
  const response = await fetch("/api/voice/speak", {
    method:"POST", headers:accountHeaders({"Content-Type":"application/json"}),
    body:JSON.stringify({text, revision, confirmedOnly}), signal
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
