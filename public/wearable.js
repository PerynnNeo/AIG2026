import { protocol, negative, parseTake, takeId, describeTake, freezeEnrollment, assertHeldOut, classify, summarize } from './emg-cues.js';

const el = id => document.getElementById(id);
const seed = ['kopi', 'card', 'takeaway', 'repeat', 'thanks', 'wait'].map(id => ({ id, cue: id }));
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
function loadCues() {
  try {
    if (sessionStorage.getItem(rentakStorageKey('silent-speech.wireframe.loan.v1')) === 'true') return [];
    const personal = JSON.parse(localStorage.getItem(rentakStorageKey('silent-speech.wireframe.personal.v1')));
    if (Array.isArray(personal?.phrases)) return personal.phrases.filter(p => p && validId(p.id) && p.id !== negative && p.cue && !p.tapOnly);
  } catch { /* Seed vocabulary also works with browser storage disabled. */ }
  return seed;
}
const cues = loadCues();
const labels = new Map(cues.map(p => [p.id, p.cue]));
let enrolled = [], trials = [], exclusions = [], model, speaker, kind, busy = false;
function option(text, value) { const opt = document.createElement('option'); opt.textContent = text; opt.value = value; return opt; }
function item(list, text) { const li = document.createElement('li'); li.textContent = text; list.append(li); }
function note(text, error = false) { el('feedback').textContent = text; el('feedback').classList.toggle('error', error); }
function chooseCues() {
  const available = model ? model.templates.map(t => t.cue) : [...labels.keys()];
  el('cue').replaceChildren(...available.map(id => option(labels.get(id), id)));
  if (model) el('cue').append(option('Negative movement (no cue expected)', negative));
  updateButtons();
}
function updateButtons() {
  el('freeze').hidden = Boolean(model);
  el('freeze').disabled = busy || !enrolled.length;
  el('process').disabled = busy || !el('cue').value;
  el('clear').disabled = busy || (!enrolled.length && !exclusions.length);
  el('download').disabled = busy || (!enrolled.length && !exclusions.length);
  el('movement').disabled = !model || el('cue').value !== negative;
  el('participant').disabled = busy || Boolean(speaker);
  el('provenance').disabled = busy || Boolean(kind);
}
function render() {
  const list = el('enrolled');
  list.replaceChildren();
  const counts = new Map();
  for (const t of enrolled) counts.set(t.cue, (counts.get(t.cue) || 0) + 1);
  for (const [id, count] of counts) item(list, labels.get(id) + ' · ' + count + ' usable ' + (count === 1 ? 'take' : 'takes'));
  if (!counts.size) item(list, 'No enrolled recordings.');
  const target = el('results');
  target.replaceChildren();
  const summary = summarize(trials);
  if (summary.length) {
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const title of ['Trial group', 'Correct / known', 'Missed', 'Wrong cue', 'False activations / negatives']) {
      const th = document.createElement('th'); th.textContent = title; th.scope = 'col'; head.append(th);
    }
    const body = table.createTBody();
    for (const g of summary) {
      const row = body.insertRow();
      for (const value of [[g.provenance, g.source, g.session, g.fit, g.condition].join(' · '), g.correct + ' / ' + g.known, g.missed, g.wrongCue, g.falseAccepts + ' / ' + g.negatives]) {
        row.insertCell().textContent = String(value);
      }
    }
    target.append(table);
  } else target.textContent = 'No held-out trials yet.';
  updateButtons();
}
function inputs() {
  const participant = el('participant').value.trim(), provenance = el('provenance').value;
  const source = el('source').value.trim(), session = el('session').value.trim();
  const cue = el('cue').value, movement = cue === negative ? el('movement').value.trim() : '';
  if (!participant || !provenance || !source || !session) throw Error('Enter a speaker code, source type, source reference and session ID.');
  if (model?.sessions.includes(session)) throw Error('Enter a new held-out capture session ID.');
  if (cue === negative && !movement) throw Error('Describe the planned negative movement.');
  return { participant, provenance, source, session, cue, movement, condition: el('condition').value, fit: model ? el('fit').value : 'Enrolment' };
}
async function addFile(file, info) {
  if (file.size > 8 * 1024 * 1024) throw Error('The file exceeds 8 MiB.');
  const rows = parseTake(await file.text());
  const id = await takeId(rows);
  const descriptor = describeTake(rows);
  const entry = { ...info, id };
  if (!model) {
    if (enrolled.some(t => t.id === id)) throw Error('Duplicate recording. Use a distinct take.');
    if (!descriptor.ok) throw Error(descriptor.reason);
    if (enrolled.length >= 200 || enrolled.filter(t => t.cue === info.cue).length >= 24) throw Error('Study capacity reached (200 enrolments, 24 per cue).');
    enrolled.push({ ...entry, descriptor });
    speaker = info.participant; kind = info.provenance;
    return 'Enrolled for ' + labels.get(info.cue) + '.';
  }
  assertHeldOut(model, entry, trials);
  if (trials.length >= 2000) throw Error('Study capacity reached (2,000 scored trials).');
  const result = classify(model, descriptor);
  trials.push({ ...entry, expected: info.cue, result });
  if (result.accepted && info.cue !== negative && info.provenance === 'Recorded sensor data') {
    const link = el('review');
    link.href = 'communication.html#wearable=' + encodeURIComponent(result.cue);
    link.textContent = 'Review “' + labels.get(result.cue) + '” in the phrasebook';
    el('handoff').hidden = false;
  }
  return result.accepted ? 'Matched ' + labels.get(result.cue) + '.' : 'Rejected · ' + result.reason + '.';
}
el('process').onclick = async () => {
  if (busy) return;
  let info;
  const files = Array.from(el('files').files);
  try {
    info = inputs();
    if (!files.length) throw Error('Choose at least one take file.');
  } catch (err) { note(err.message, true); return; }
  busy = true; updateButtons();
  el('outcomes').replaceChildren(); el('handoff').hidden = true;
  let succeeded = 0;
  for (const file of files) {
    try {
      const message = await addFile(file, info); succeeded++; item(el('outcomes'), file.name + ' · ' + message);
    } catch (err) {
      exclusions.push({ ...info, phase: model ? 'evaluation' : 'enrolment', reason: err.message });
      item(el('outcomes'), file.name + ' · Excluded · ' + err.message);
    }
  }
  busy = false; el('files').value = '';
  note((model ? 'Scored ' : 'Enrolled ') + succeeded + ' of ' + files.length + ' recordings.'); render();
};
el('cue').onchange = updateButtons;
el('freeze').onclick = () => {
  try { model = freezeEnrollment(enrolled); }
  catch (err) { note(err.message, true); return; }
  el('stage').textContent = 'Score held-out takes';
  el('instructions').textContent = 'Use a separate capture session. Select the intended cue or negative movement before loading its recording. Keep the same speaker and source type. The matching rule stays fixed.';
  el('process').textContent = 'Score takes';
  el('trial-fields').hidden = false; el('session').value = ''; el('session').focus();
  el('outcomes').replaceChildren();
  chooseCues(); render(); note('Enrolment frozen. Enter details for the held-out session.');
};
el('clear').onclick = () => {
  if (confirm('Clear all enrolment features and trial results in this tab? Export the report first if you need a copy.')) location.reload();
};
el('download').onclick = () => {
  const report = { protocol, exportedAt: new Date().toISOString(), participant: speaker, provenance: kind,
    status: model ? 'frozen' : 'enrolling', labels: Object.fromEntries([...new Set(enrolled.map(t => t.cue))].map(id => [id, labels.get(id)])),
    sessions: model?.sessions || [...new Set(enrolled.map(t => t.session))],
    cutoffs: model?.templates.map(t => ({ cue: t.cue, cutoff: t.cutoff })) || [],
    enrolment: enrolled.map(({ descriptor, ...t }) => ({ ...t, durationMs: descriptor.durationMs, rateHz: descriptor.rateHz })),
    groups: summarize(trials), trials, exclusions };
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = 'rentak-wearable-study.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
};
chooseCues(); render();
if (!cues.length) note('There are no available cue phrases. Open your personal phrasebook outside a loan session to add cues.', true);
