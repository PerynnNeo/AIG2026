import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {laptopCadenceSummary} from '../public/live-camera-input.js';

function sample(start, end, playbackStart, playbackEnd) {
  const track = Object.assign(new EventTarget(), {readyState:'live'});
  const video = new EventTarget();
  const signal = new AbortController().signal;
  const counts = [start, end], quality = [playbackStart, playbackEnd], times = [6500, 9500];
  track.rentakFrameCounts = () => counts.shift();
  if (playbackStart) video.getVideoPlaybackQuality = () => quality.shift();
  return laptopCadenceSummary(video, track, signal, {sampleMs:1, now:() => times.shift()});
}

test('laptop test measures received and presented deltas over the actual elapsed time', async () => {
  const msg = await sample({received:700, drawn:694}, {received:760, drawn:753},
    {totalVideoFrames:696, droppedVideoFrames:4}, {totalVideoFrames:756, droppedVideoFrames:7});
  assert.equal(msg, '20.0 FPS received, 19.0 FPS shown in preview.');
});

test('a presentation deficit and a low incoming rate produce distinct guidance', async () => {
  const slowPreview = await sample({received:100, drawn:97}, {received:160, drawn:157},
    {totalVideoFrames:90, droppedVideoFrames:1}, {totalVideoFrames:150, droppedVideoFrames:31});
  assert.match(slowPreview, /20\.0 FPS received, 10\.0 FPS shown in preview/);
  assert.match(slowPreview, /PC is processing fewer frames/);
  const slowInput = await sample({received:10, drawn:10}, {received:40, drawn:40},
    {totalVideoFrames:10, droppedVideoFrames:0}, {totalVideoFrames:40, droppedVideoFrames:0});
  assert.match(slowInput, /10\.0 FPS received, 10\.0 FPS shown in preview/);
  assert.match(slowInput, /Fewer than 15 FPS are reaching this PC/);
});

test('unavailable, unsupported zero, and reset playback counters fall back to measured draws', async () => {
  const zero = {totalVideoFrames:0, droppedVideoFrames:0};
  for (const [start, end] of [[null,null], [zero,zero], [{totalVideoFrames:160,droppedVideoFrames:5},zero]]) {
    const message = await sample({received:50, drawn:43}, {received:110, drawn:100}, start, end);
    assert.equal(message, '20.0 FPS received, 19.0 FPS drawn to canvas.');
  }
});

test('cancel and disconnect release cadence test listeners without waiting for the sampling window', async () => {
  for (const mode of ['cancel','ended','video-error','already-aborted']) {
    const track = Object.assign(new EventTarget(), {readyState:'live', rentakFrameCounts:() => ({received:4,drawn:3})});
    const video = new EventTarget(), abort = new AbortController();
    if (mode === 'already-aborted') abort.abort();
    const pending = laptopCadenceSummary(video, track, abort.signal, {sampleMs:60000});
    if (mode === 'cancel') abort.abort();
    if (mode === 'ended') track.dispatchEvent(new Event('ended'));
    if (mode === 'video-error') video.dispatchEvent(new Event('error'));
    await assert.rejects(pending, mode === 'ended' ? /disconnected/ :
      mode === 'video-error' ? /preview stopped/ : {name:'AbortError'});
    assert.equal(getEventListeners(track, 'ended').length, 0);
    assert.equal(getEventListeners(video, 'error').length, 0);
    assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
  }
});
