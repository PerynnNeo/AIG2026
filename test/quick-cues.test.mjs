import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('saved cue templates still distinguish independent example traces', () => {
  const context = vm.createContext({});
  for (const name of ['engine.js', 'examples.js']) {
    const source = readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
    vm.runInContext(source, context, {filename:name});
  }
  const {matcher, examples} = vm.runInContext('({matcher:SpeechMatch, examples:CueExamples})', context);
  const model = matcher.modelFrom(examples.bank());
  const read = (cue, training=model) => matcher.classify(matcher.prepare(examples.frames(cue), 'mesh'), training, {allowSingle:true});
  assert.deepEqual(Array.from(model, cue=>cue.id), ['kopi', 'repeat', 'wait']);
  for (const cue of model) {
    const result = read(cue.id);
    assert.equal(result.state, 'match');
    assert.equal(result.ranks[0].id, cue.id);
    assert.equal(read(cue.id, [cue]).state, 'candidate');
  }
  assert.equal(read('still').state, 'retry');
});
