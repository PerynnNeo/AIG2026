import test from 'node:test';
import assert from 'node:assert/strict';
import {setupDestination} from '../public/onboarding-destination.js';

test('legacy bookmarks open Live and keep clinic, loan and saved-message handoffs', t => {
  globalThis.location = new URL('http://localhost/onboarding.html');
  t.after(() => { delete globalThis.location; });
  for (const old of ['/sentence.html','/index.html#teach','/#quick','/communication.html#book']) {
    assert.equal(setupDestination(old), '/live.html');
    assert.equal(setupDestination(old,'typing'), '/live.html#type');
  }
  for (const hash of ['#clinic','#lab','#speak','#wearable=kopi','#matched=kopi']) {
    assert.equal(setupDestination('/index.html'+hash), '/communication.html'+hash);
    assert.equal(setupDestination('/communication.html'+hash), '/communication.html'+hash);
  }
  assert.equal(setupDestination('/live.html#session-tools'), '/live.html#session-tools');
  location.hash = '#clinic';
  assert.equal(setupDestination('/index.html'), '/communication.html#clinic');
  assert.equal(setupDestination('https://other.invalid/index.html'), '/live.html');
  assert.equal(setupDestination('/unrecognised.html'), '/live.html');
});
