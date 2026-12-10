import {accountHeaders} from './account-api.js';
export async function requestCloudAudio(text, signal) {
  // The speech endpoint checks the current account and voice on every request.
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
