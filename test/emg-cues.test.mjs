import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTake, takeId, describeTake, freezeEnrollment, classify, assertHeldOut, negative, summarize } from '../public/emg-cues.js';

// Synthetic signals with deliberately distinct channel patterns test the code. They are not wearer measurements.
const header = 'timestamp_ms,ch1,ch2,ch3,ch4';
function fixture(activeChannel, take = 0) {
  const lines = [header];
  const start = 430 + take * 2;
  for (let t = 0; t <= 1500; t += 2) {
    const burst = t > start && t < start + 700 ? Math.sin(Math.PI * (t - start) / 700) : 0;
    const signals = Array.from({ length: 4 }, (_, c) => {
      const quiet = 0.025 * Math.sin(t * (0.3 + 0.01 * c) + take);
      const gain = activeChannel === c ? 1.2 + take * 0.02 : 0;
      return (quiet + gain * burst * Math.sin(t * 0.43 + c)).toFixed(6);
    });
    lines.push([t, ...signals].join(','));
  }
  return lines.join('\r\n');
}
async function enrolled(cue, c, k) {
  const rows = parseTake(fixture(c, k)), descriptor = describeTake(rows);
  assert.equal(descriptor.ok, true);
  return { cue, id: await takeId(rows), session: 'enrol', descriptor };
}
async function modelForTests() {
  const takes = await Promise.all([0, 1, 2].flatMap(k => [enrolled('alpha', 0, k), enrolled('beta', 2, k)]));
  return { takes, model: freezeEnrollment(takes) };
}

test('synthetic four-channel CSV validates timestamps, header, channels and near-identical copies', async () => {
  assert.throws(() => parseTake('time,x,y,z,w\n0,1,2,3,4'), /header/);
  assert.throws(() => parseTake(header + '\n0,1,2,,4'), /numeric/);
  assert.throws(() => parseTake(header + '\n0,1,2,3,4\n0,2,3,4,5'), /increase/);
  assert.throws(() => parseTake(header + '\n0,1,NaN,3,4'), /numeric/);
  const rows = parseTake('\uFEFF' + fixture(0));
  const shifted = rows.map(([t, ...rest]) => [t + 9999, ...rest]);
  assert.equal(await takeId(rows), await takeId(shifted));
  assert.notEqual(await takeId(rows), await takeId(parseTake(fixture(0, 1))));
});
test('synthetic held-out recordings can match while dropout, weak movement and novel cues reject', async () => {
  const { model } = await modelForTests();
  const fresh = parseTake(fixture(0, 4));
  assert.equal(classify(model, describeTake(fresh)).cue, 'alpha');
  assert.equal(classify(model, describeTake(parseTake(fixture(2, 4)))).cue, 'beta');
  assert.equal(classify(model, describeTake(parseTake(fixture(1, 5)))).accepted, false);
  assert.match(classify(model, describeTake(parseTake(fixture(-1)))).reason, /rest/);
  assert.match(classify(model, describeTake(fresh.filter(r => r[0] < 650 || r[0] > 800))).reason, /dropout/);
  assert.match(describeTake(fresh.map(r => [r[0], r[1], 0, r[3], r[4]])).reason, /flat/);
});
test('synthetic tied templates, invalid enrolment and evaluation leakage are rejected', async () => {
  const { takes, model } = await modelForTests();
  assert.throws(() => freezeEnrollment(takes.slice(0, 2)), /three distinct/);
  assert.throws(() => freezeEnrollment([...takes, takes[0]]), /distinct/);
  assert.throws(() => assertHeldOut(model, { session: 'held-out', id: takes[0].id }, []), /already used/);
  assert.throws(() => assertHeldOut(model, { session: 'enrol', id: 'fresh' }, []), /held-out session/);
  assert.throws(() => assertHeldOut(model, { session: 'refit', id: 'tested' }, [{ id: 'tested' }]), /already used/);
  const first = model.templates[0];
  const tied = { templates: [first, { ...first, cue: 'tied' }] };
  assert.match(classify(tied, takes[0].descriptor).reason, /ambiguous/);
});
test('synthetic trial accounting retains session, refit, provenance, failed positives and negative denominators', () => {
  const common = { session: 'new-day', fit: 'refit', provenance: 'Synthetic fixture', source: 'test-only', condition: 'covered' };
  const trial = (expected, cue) => ({ ...common, expected, result: { cue, accepted: cue !== null } });
  const rows = [trial('a', 'a'), trial('b', null), trial('a', 'b'), trial(negative, 'b'), trial(negative, null)];
  const g = summarize([...rows, { ...rows[0], fit: 'same' }]);
  assert.deepEqual(g[0], { ...common, known: 3, correct: 1, missed: 1, wrongCue: 1, negatives: 2, falseAccepts: 1, correctRejects: 1 });
  assert.equal(g.length, 2);
});
