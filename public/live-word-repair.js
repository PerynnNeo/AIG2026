// Offsets are JS string indices so identical words and surrounding punctuation
// stay exactly where the speaker saw them, including in mixed-script captions.
export function wordSpans(text) {
  const words = /\p{N}+(?:[.,:]\p{N}+)+|[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’‐‑-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu;
  return Array.from(text.matchAll(words), match => ({
    word:match[0], start:match.index, end:match.index + match[0].length
  }));
}

export function singleWord(value) {
  const text = value.trim();
  const [first] = wordSpans(text);
  return first?.word === text ? text : "";
}

function capturedWord(value) {
  if (typeof value !== "string") return "";
  // Decoders may add sentence punctuation to an isolated word.
  return singleWord(value.trim().replace(/^[“‘"'(]+|[”’"').,!?;:]+$/gu, ""));
}

export function replaceSelectedWord(text, span, replacement) {
  const word = singleWord(replacement);
  if (!word || !span || text.slice(span.start, span.end) !== span.word) return null;
  return text.slice(0, span.start) + word + text.slice(span.end);
}

export function bindWordRepair({getLatest, getRecord, canCapture, canSpeak, onOpen, captureWord, onCommit}) {
  const el = id => document.getElementById(id);
  const panel = el("word-repair"), opener = el("repair-latest"), choices = el("repair-words");
  const input = el("repair-input"), status = el("repair-status"), notice = el("repair-notice");
  let target = null, index = -1, capture = null, committing = false;

  function stopCapture() {
    const pending = capture;
    capture = null;
    pending?.abort();
  }

  function updatePanel() {
    const span = target?.spans[index];
    const word = singleWord(input.value);
    const changed = !!span && !!word && word !== span.word;
    el("repair-fields").hidden = !span;
    input.disabled = !span || !!capture;
    el("repair-mouth").hidden = !!capture;
    el("repair-mouth").disabled = !canCapture();
    el("repair-mouth").title = canCapture() ? "" : "Available between phrases in a live camera session.";
    el("repair-stop").hidden = !capture;
    el("repair-preview-block").hidden = !changed;
    const preview = el("repair-preview");
    if (changed) {
      const expected = replaceSelectedWord(target.text, span, word);
      if (preview.textContent !== expected) {
        const marked = document.createElement("mark");
        marked.textContent = word;
        preview.replaceChildren(target.text.slice(0, span.start), marked, target.text.slice(span.end));
      }
    } else if (preview.textContent) preview.replaceChildren();
    el("repair-show").disabled = !changed || !!capture;
    el("repair-speak").disabled = !changed || !!capture || !canSpeak();
    el("repair-speak").title = canSpeak()
      ? "Show the full caption and speak the correction or the remaining words."
      : "Enable voice to speak the correction.";
  }

  function refresh() {
    const latest = getLatest();
    opener.hidden = !latest || latest.source === "typed" || !/[\p{L}\p{N}]/u.test(latest.text);
    opener.setAttribute("aria-expanded", String(!!target && target.id === latest?.id));
    if (!target || committing) return;
    const current = getRecord(target.id);
    if (!current || current.revision !== target.revision || current.text !== target.text) {
      close(panel.contains(document.activeElement));
      notice.textContent = "This reading changed. Reopen it to edit the current words.";
      notice.hidden = false;
      return;
    }
    updatePanel();
  }

  function close(restoreFocus = false) {
    const invoker = target?.invoker;
    target = null;
    stopCapture();
    index = -1;
    panel.hidden = true;
    opener.setAttribute("aria-expanded", "false");
    notice.hidden = true;
    choices.replaceChildren();
    input.value = "";
    el("repair-preview").replaceChildren();
    status.textContent = "";
    if (restoreFocus && invoker?.isConnected && !invoker.hidden) invoker.focus();
  }

  function select(position) {
    if (position === index) {
      (capture ? el("repair-stop") : input).focus();
      return;
    }
    stopCapture();
    index = position;
    const span = target.spans[index];
    for (const button of choices.children) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.index) === index));
    }
    el("repair-label").textContent = "Replace “" + span.word + "” with";
    input.value = "";
    input.removeAttribute("aria-invalid");
    status.textContent = "";
    updatePanel();
    input.focus();
  }

  function open(record, invoker = opener) {
    if (!record || record.source === "typed") return;
    refresh();
    if (target?.id === record.id) {
      (index < 0 ? choices.firstElementChild : capture ? el("repair-stop") : input).focus();
      return;
    }
    close();
    onOpen(record);
    const current = getRecord(record.id);
    if (!current) return;
    const spans = wordSpans(current.text);
    if (!spans.length) return;
    target = {id:current.id, revision:current.revision, text:current.text, spans, invoker};
    panel.hidden = false;
    for (const [i, span] of spans.entries()) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.index = String(i);
      button.textContent = span.word;
      button.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-label", span.word + ", word " + (i + 1) + " of " + spans.length);
      button.onclick = () => select(i);
      choices.append(button);
    }
    const disputed = new Set((current.wordChanges || []).map(change => change.raw?.toLowerCase()));
    const candidates = spans.map((s, i) => disputed.has(s.word.toLowerCase()) ? i : -1).filter(i => i >= 0);
    if (spans.length === 1 || candidates.length === 1) select(candidates[0] ?? 0);
    else choices.firstElementChild.focus();
    refresh();
  }

  async function mouthAgain() {
    refresh();
    if (!target || index < 0 || capture || !canCapture()) return;
    const pending = new AbortController();
    capture = pending;
    status.textContent = "Mouth the replacement word once, then pause.";
    updatePanel();
    el("repair-stop").focus();
    try {
      const result = await captureWord({id:target.id, revision:target.revision, index, signal:pending.signal});
      if (capture !== pending) return;
      const candidate = capturedWord(result);
      if (candidate) {
        input.value = candidate;
        input.removeAttribute("aria-invalid");
        status.textContent = "The reader saw “" + candidate + "”. Review the word before sharing.";
      } else {
        status.textContent = "The reader couldn’t pick out one word. Try again or type it.";
      }
    } catch (error) {
      if (capture !== pending) return;
      status.textContent = error?.message || "Word capture ended. Try again or type your replacement.";
    } finally {
      if (capture === pending) {
        capture = null;
        refresh();
        if (target) input.focus();
      }
    }
  }

  function commit(speak) {
    refresh();
    if (!target || capture || (speak && !canSpeak())) return;
    const word = singleWord(input.value);
    const text = replaceSelectedWord(target.text, target.spans[index], word);
    if (!text || text === target.text) return;
    committing = true;
    try {
      const accepted = onCommit({id:target.id, revision:target.revision, original:target.text, text, word, index, speak});
      if (accepted !== false) close(true);
    } finally {
      committing = false;
      refresh();
    }
  }

  opener.onclick = () => open(getLatest());
  el("repair-close").onclick = () => close(true);
  el("repair-mouth").onclick = mouthAgain;
  el("repair-stop").onclick = () => {
    stopCapture();
    status.textContent = "Word capture cancelled.";
    refresh();
    input.focus();
  };
  input.oninput = () => {
    const invalid = !!input.value.trim() && !singleWord(input.value);
    input.setAttribute("aria-invalid", String(invalid));
    status.textContent = invalid ? "Enter one replacement word." : "";
    updatePanel();
  };
  el("repair-show").onclick = () => commit(false);
  el("repair-speak").onclick = () => commit(true);
  panel.onkeydown = event => {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      if (capture) el("repair-stop").click();
      else close(true);
    }
  };
  return {open, refresh, close};
}
