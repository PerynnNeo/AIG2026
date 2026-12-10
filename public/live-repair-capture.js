// Claim a single new camera turn for an inline correction. A cancelled or
// rejected take keeps its ID until phrase end so late drafts cannot leak out.
export function createRepairCapture() {
  const claimed = new Set();
  let pending = null;
  let withdrawnAt = -Infinity;

  function settle(error, word) {
    if (!pending) return;
    const take = pending;
    pending = null;
    clearTimeout(take.timer);
    take.signal.removeEventListener("abort", take.abort);
    if (!take.id) withdrawnAt = performance.now();
    if (error) take.reject(error);
    else take.resolve(word);
  }

  function request(signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (pending) return Promise.reject(Error("A word reading is already in progress."));
    return new Promise((resolve, reject) => {
      const abort = () => settle(new DOMException("Word reading cancelled.", "AbortError"));
      const timer = setTimeout(() => settle(Error("No word was captured in time. Try again or type it.")), 12000);
      pending = {id: null, word: "", signal, resolve, reject, timer, abort};
      signal.addEventListener("abort", abort, {once: true});
    });
  }

  function start({phraseId, onsetWall}) {
    if (onsetWall <= withdrawnAt) {
      claimed.add(phraseId);
    } else if (pending && !pending.id) {
      // The tracker estimates onset from its pre-roll. Its first moving frame
      // may precede the button click even though this turn was just detected.
      pending.id = phraseId;
      claimed.add(phraseId);
    }
  }

  function candidate(id, word) {
    if (id === pending?.id) pending.word = word;
  }

  function fail(id, reason) {
    if (pending && (id == null || pending.id === id)) settle(Error(reason));
  }

  function end({phraseId, reason}) {
    if (!claimed.delete(phraseId)) return false;
    if (phraseId === pending?.id) {
      if (pending.word && ["pause", "manual"].includes(reason)) settle(null, pending.word);
      else settle(Error("No single word was clear. Try again or type the replacement."));
    }
    return true;
  }

  function reset() {
    fail(null, "The camera session ended. You can still type the replacement.");
    claimed.clear();
    withdrawnAt = -Infinity;
  }
  return {request, start, owns: id => claimed.has(id), candidate, fail, end, reset};
}
