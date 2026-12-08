/** Local reference-conditioned English TTS. No audio or message text is sent to a server. */
export function createVoiceEngine(onStatus = () => {}) {
  let worker;
  let closed = false;
  let nextId = 0;
  const pending = new Map();

  function stop(error) {
    worker?.terminate();
    worker = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function startWorker() {
    const instance = new Worker(new URL('./voice-worker.js', import.meta.url), { type: 'module', name: 'personal-voice' });
    instance.onmessage = ({ data }) => {
      const request = pending.get(data.id);
      if (!request) return;
      if (data.type === 'status') {
        onStatus(data.message);
        return;
      }
      pending.delete(data.id);
      if (data.type === 'audio' && data.samples instanceof Float32Array && data.samples.length && data.sampleRate === 24000) {
        request.resolve({ samples: data.samples, sampleRate: data.sampleRate });
      } else {
        request.reject(new Error(data.message || 'The voice model returned no playable audio. Please try again.'));
      }
    };
    instance.onerror = () => stop(new Error('The personal-voice worker could not start or stopped unexpectedly. Open the app directly in a current desktop browser over HTTPS, allow module workers, and close other memory-heavy tabs before retrying.'));
    instance.onmessageerror = () => stop(new Error('The browser could not exchange audio with the personal-voice worker. Reload the app in a current desktop browser.'));
    return instance;
  }

  return {
    async synthesize(text, referenceMonoFloat32, referenceSampleRate) {
      if (closed) throw new Error('This voice session has been closed. Open a new session to speak.');
      const sentence = typeof text === 'string' ? text.trim() : '';
      if (!sentence) throw new Error('Enter or confirm the sentence to speak.');
      if (!(referenceMonoFloat32 instanceof Float32Array) || !Number.isFinite(referenceSampleRate) || referenceSampleRate <= 0) {
        throw new Error('Choose a decodable recording of the reference voice.');
      }
      if (referenceMonoFloat32.length < 3 * referenceSampleRate) {
        throw new Error('The voice clip is too short. Choose 5–10 seconds of clear speech.');
      }
      if (typeof Worker === 'undefined') throw new Error('Personal voice needs a desktop browser that supports module workers.');
      if (!worker) {
        try { worker = startWorker(); }
        catch { throw new Error('Allow the app to start its local module worker. Open it directly over HTTPS or localhost in a current desktop browser.'); }
      }
      // Preserve the original buffer so the user can reuse or replace their recording.
      const reference = referenceMonoFloat32.slice(0, Math.ceil(15 * referenceSampleRate));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try { worker.postMessage({ id, text: sentence, reference, rate: referenceSampleRate }, [reference.buffer]); }
        catch (error) { pending.delete(id); reject(error); }
      });
    },

    dispose() {
      closed = true;
      stop(new DOMException('The personal-voice session was closed.', 'AbortError'));
    },
  };
}
