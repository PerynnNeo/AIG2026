// Usage: node scripts/verify-laptop-camera.mjs [msedge|chrome]
// Requires Playwright for Node and the selected browser (default: Playwright Chromium).
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createRentakServer} from '../server.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function close(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  return closed;
}

async function makeLaptopCamera(page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    return ['red', 'blue'].map(color => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });
  });
  const images = encoded.map(value => Buffer.from(value, 'base64'));
  const path = '/' + randomBytes(16).toString('base64url') + '/stream.mjpg';
  let active = false;
  let connections = 0;
  const server = createServer((req, res) => {
    if (req.url !== path || req.method !== 'GET' || active) {
      res.writeHead(active ? 409 : 404).end();
      return;
    }
    active = true;
    connections++;
    res.writeHead(200, {'Content-Type': 'multipart/x-mixed-replace; boundary=frame'});
    let n = 0;
    function send() {
      const image = images[n++ % images.length];
      res.write('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + image.length + '\r\n\r\n');
      res.write(image);
      res.write('\r\n');
    }
    send();
    const timer = setInterval(send, 100);
    res.on('close', () => {
      clearInterval(timer);
      active = false;
    });
  });
  const url = await listen(server) + path;
  return {
    server, url,
    get connections() { return connections; },
    async waitForRelease() {
      for (let i = 0; active && i < 100; i++) await delay(50);
      assert.equal(active, false, 'Stopping the Rentak track should disconnect the laptop viewer');
    }
  };
}

async function readMovingFrames(video) {
  if (video.srcObject.getVideoTracks().length !== 1 || video.srcObject.getAudioTracks().length)
    throw Error('Expected exactly one video track and no audio');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  const colors = new Set();
  const deadline = performance.now() + 5000;
  while (colors.size < 2 && performance.now() < deadline) {
    ctx.drawImage(video, 0, 0, 1, 1);
    const [red, , blue] = ctx.getImageData(0, 0, 1, 1).data;
    if (red - blue > 100) colors.add('red');
    if (blue - red > 100) colors.add('blue');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  return {width: video.videoWidth, height: video.videoHeight, colors: [...colors].sort()};
}

async function accountForm(page, username, password) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#auth-submit').click();
}

const stateDir = await mkdtemp(join(tmpdir(), 'rentak-laptop-camera-'));
const app = createRentakServer({stateDir});
let browser, laptop;
try {
  const origin = await listen(app);
  browser = await chromium.launch({channel: process.argv[2], args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'
  ]});
  const page = await browser.newPage();
  laptop = await makeLaptopCamera(page);
  // Preserve the production camera and preview. The test pattern needs no face model.
  await page.route('**/sentence-camera.js', route => route.fulfill({contentType: 'text/javascript',
    body: "export * from './sentence-camera.js?actual'; export async function prepareTracker() { return {}; }"
  }));
  await page.goto(origin + '/onboarding.html');
  const password = randomBytes(16).toString('hex');
  await page.locator('#switch-register').click();
  await accountForm(page, 'Laptop webcam check', password);
  await page.locator('#dismiss-roadmap').click();
  const intro = page.locator('#intro');
  await intro.getByText('Connect laptop webcam', {exact: true}).click();
  await intro.getByLabel('Laptop webcam link').fill(laptop.url);
  await intro.getByRole('button', {name: 'Use laptop webcam'}).click();

  await page.locator('#consent').check();
  await page.locator('#begin-readings').click();
  await page.locator('#camera-state').filter({hasText: /^On$/}).waitFor({state: 'attached'});
  const expected = {width: 160, height: 120, colors: ['blue', 'red']};
  assert.deepEqual(await page.locator('#camera').evaluate(readMovingFrames), expected);
  await page.locator('#pause').click();
  await laptop.waitForRelease();

  await page.locator('#use-typing').click();
  await page.locator('#enter-app').click();
  await page.waitForURL('**/live.html*');
  const cameraTest = page.getByRole('button', {name: 'Test camera', exact: true});
  const result = page.locator('#camera-result');
  const placeholder = page.locator('#cam-empty');
  const videoState = page.locator('#video-state');
  await cameraTest.click();
  await result.filter({hasText: 'Measuring the laptop feed'}).waitFor();
  assert.ok(await placeholder.isHidden());
  assert.equal(await videoState.textContent(), 'Preview');
  assert.deepEqual(await page.locator('#cam').evaluate(readMovingFrames), expected);
  await page.getByRole('button', {name: 'Cancel camera test'}).click();
  await result.filter({hasText: 'Camera test cancelled.'}).waitFor();
  await laptop.waitForRelease();
  assert.ok(await placeholder.isVisible());
  assert.equal(await videoState.textContent(), 'Off');
  assert.ok(await page.locator('#start').isEnabled());
  assert.ok(await page.locator('#camera-input').isEnabled());
  for (let attempt = 0; attempt < 2; attempt++) {
    const previous = laptop.connections;
    await cameraTest.click();
    await result.filter({hasText: 'delivered video at 160 × 120'}).waitFor();
    const summary = await result.textContent();
    const rates = /([\d.]+) FPS received, ([\d.]+) FPS (shown in preview|drawn to canvas)/.exec(summary);
    assert.ok(rates, 'Live should show both the incoming and preview frame rates');
    assert.ok(Number(rates[1]) > 0 && Number(rates[2]) > 0, 'Both counters should advance with the moving test pattern');
    console.log(summary);
    assert.ok(laptop.connections > previous, 'Live should reopen the saved laptop source');
    await laptop.waitForRelease();
    assert.ok(await placeholder.isVisible());
    assert.equal(await videoState.textContent(), 'Off');
  }

  // Use a second account in the same browser, preserving the first account's stored URL.
  await page.goto(origin + '/onboarding.html?manage=1');
  await page.locator('#sign-out').click();
  await page.locator('#switch-register').click();
  await accountForm(page, 'Another camera user', password);
  await page.locator('#dismiss-roadmap').click();
  await intro.getByText('Connect laptop webcam', {exact: true}).click();
  assert.equal(await intro.getByRole('button', {name: 'Forget link', includeHidden: true}).isVisible(), false);
  await page.locator('#sign-out').click();
  await page.locator('#switch-login').click();
  await accountForm(page, 'Laptop webcam check', password);
  await page.locator('#enter-app').click();
  await page.getByText('Connect laptop webcam', {exact: true}).click();
  await page.getByRole('button', {name: 'Forget link'}).click();
  const beforePC = laptop.connections;
  await cameraTest.click();
  await page.locator('#camera-result').filter({hasText: /fake_device.*delivered video/i}).waitFor();
  assert.doesNotMatch(await result.textContent(), /FPS/);
  assert.equal(laptop.connections, beforePC, 'Forgetting the link should restore the PC camera');
  console.log('PASS: moving video-only calibration preview, Live test and reopen, viewer released on stop, account isolation and PC camera after Forget link.');
} finally {
  await browser?.close();
  if (laptop) await close(laptop.server);
  await close(app);
  await rm(stateDir, {recursive: true, force: true});
}
