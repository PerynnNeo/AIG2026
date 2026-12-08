import {accountHeaders} from './account-api.js';
export async function requestCloudAudio(text, signal) {
  const status = await fetch("/api/voice/status", {signal, headers:accountHeaders(), cache:"no-store"});
  if (!status.ok) throw Error("Could not reach the Rentak voice server.");
  const profile = await status.json();
  if (profile.requiresVerification) throw Error("Verify this clone with ElevenLabs before using it.");
  if (!profile.ready) throw Error("Set up an ElevenLabs voice in Voice & call setup first.");
  const response = await fetch("/api/voice/speak", {
    method:"POST", headers:accountHeaders({"Content-Type":"application/json"}), body:JSON.stringify({text}), signal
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
