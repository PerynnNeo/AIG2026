import test from "node:test";
import assert from "node:assert/strict";
import {wordSpans, replaceSelectedWord, singleWord} from "../public/live-word-repair.js";

test("repair uses the selected occurrence and retains exact spacing, case and punctuation", () => {
  const original = "Mum — could YOU pass  that to ‘Mum’?";
  const words = wordSpans(original);
  const last = words.at(-1);
  assert.equal(original.slice(last.start, last.end), "Mum");
  assert.equal(replaceSelectedWord(original, last, "Mae"), "Mum — could YOU pass  that to ‘Mae’?");
  assert.equal(replaceSelectedWord(original, words[0], "Nan"), "Nan — could YOU pass  that to ‘Mum’?");
});

test("names, contractions, times and accented letters are selectable as whole words", () => {
  const text = "📅 At 10:30, Chloë and Jose\u0301-Marie won’t call O’Shea.";
  const words = wordSpans(text);
  assert.deepEqual(words.map(item => item.word), ["At", "10:30", "Chloë", "and", "Jose\u0301-Marie", "won’t", "call", "O’Shea"]);
  for (const span of words) assert.equal(text.slice(span.start, span.end), span.word);
  assert.equal(replaceSelectedWord(text, words[1], " 9:45 "), text.replace("10:30", "9:45"));
});

test("a word repair rejects empty input, multiple words, extra punctuation and stale source positions", () => {
  for (const invalid of ["", "  ", "two words", "Dad!", "--", "a/b"]) assert.equal(singleWord(invalid), "");
  const text = "Water please.";
  const span = wordSpans(text)[0];
  assert.equal(replaceSelectedWord(text, span, "some water"), null);
  assert.equal(replaceSelectedWord("Tea please.", span, "Milk"), null);
  assert.equal(replaceSelectedWord(text, undefined, "Milk"), null);
});
