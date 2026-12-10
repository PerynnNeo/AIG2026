import test from "node:test";
import assert from "node:assert/strict";
import {openLaptopCamera} from "../public/laptop-camera-stream.js";

const url = "http://192.168.0.2:8765/0123456789012345678901/stream.mjpg";
const turn = () => new Promise(resolve => setImmediate(resolve));
const encode = text => new TextEncoder().encode(text);
const header = size => encode("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + size + "\r\n\r\n");
function part(bytes) { return Buffer.concat([header(bytes.length), bytes, encode("\r\n")]); }
function setGlobal(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {value, configurable:true});
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

function fixture(t, options = {}) {
  const track = Object.assign(new EventTarget(), {readyState:"live", stop() { this.readyState = "ended"; }});
  const stream = {getVideoTracks:() => [track], getTracks:() => [track]};
  const draws = [], requests = [], closedImages = [];
  const canvas = {
    getContext:() => ({drawImage:image => draws.push(image.bytes)}),
    captureStream:() => stream
  };
  let body, cancels = 0;
  const readable = new ReadableStream({start(controller) { body = controller; }, cancel() { cancels++; }});
  setGlobal(t, "document", {createElement:name => { assert.equal(name, "canvas"); return canvas; }});
  setGlobal(t, "window", new EventTarget());
  setGlobal(t, "rentakAccount", {id:"fixture-account"});
  setGlobal(t, "fetch", async (path, init) => {
    requests.push({path, init});
    const queued = options.responses?.[requests.length - 1];
    if (queued) return queued;
    return options.response?.clone() ?? new Response(readable, {headers:{"Content-Type":'multipart/x-mixed-replace; boundary="frame"'}});
  });
  setGlobal(t, "createImageBitmap", options.decode ?? (async blob => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return {width:640, height:480, bytes, close:() => closedImages.push(bytes)};
  }));
  return {body, track, stream, draws, requests, closedImages, canvas, cancels:() => cancels};
}

test("laptop camera draws complete JPEGs across arbitrary multipart splits and stops its POST with the track", async t => {
  const f = fixture(t), payload = encode("JPEG with \r\n--frame\r\n inside its body");
  const messages = [];
  let delivered = false, ended = 0;
  f.track.addEventListener("ended", () => ended++);
  const opening = openLaptopCamera(url, {onStatus:s => messages.push(s)}).then(stream => { delivered = true; return stream; });
  const combined = Buffer.concat([part(payload), part(encode("second JPEG"))]);
  const split = header(payload.length).length + 4;
  for (const byte of combined.subarray(0, split)) f.body.enqueue(Uint8Array.of(byte));
  await turn();
  assert.equal(delivered, false);
  f.body.enqueue(combined.subarray(split));
  assert.equal(await opening, f.stream);
  await turn();
  assert.deepEqual(f.draws, [payload, encode("second JPEG")]);
  assert.deepEqual(f.closedImages, f.draws);
  assert.deepEqual(f.track.rentakFrameCounts(), {received:2, drawn:2});
  assert.deepEqual([f.canvas.width, f.canvas.height], [640, 480]);
  assert.equal(f.track.rentakCameraLabel, "Laptop camera");
  const [{path, init}] = f.requests;
  assert.equal(path, "/api/camera/laptop");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), {url});
  assert.equal(init.headers["X-Rentak-Account"], "fixture-account");
  assert.ok(messages.every(s => !s.includes("0123456789012345678901")));
  f.track.stop();
  f.track.stop();
  assert.equal(init.signal.aborted, true);
  assert.equal(f.cancels(), 1);
  assert.equal(ended, 0);
  assert.equal(f.canvas.width, 0);
});

test("only an explicit null requests the server-configured camera", async t => {
  const f = fixture(t, {response:Response.json({error:"Test ended."}, {status:400})});
  for (const input of [null, "", undefined, url]) await assert.rejects(openLaptopCamera(input), /Test ended/);
  assert.deepEqual(f.requests.map(({init}) => JSON.parse(init.body)), [{configured:true}, {url:""}, {}, {url}]);
});

test("a slow decoder paints the first frame then the newest complete frame from each burst", async t => {
  const starts = [], closes = [];
  let release;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const f = fixture(t, {decode:async blob => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    starts.push(bytes[0]);
    await new Promise(resolve => { release = resolve; });
    return {width:640, height:480, bytes, close:() => closes.push(bytes[0])};
  }});
  const opening = openLaptopCamera(url, {signal:controller.signal});
  f.body.enqueue(part(Uint8Array.of(1)));
  await turn();
  const fourth = part(Uint8Array.of(4));
  f.body.enqueue(Buffer.concat([part(Uint8Array.of(2)), part(Uint8Array.of(3)), fourth.subarray(0, -3)]));
  await turn();
  assert.deepEqual(starts, [1]);
  assert.deepEqual(f.draws, []);
  release();
  assert.equal(await opening, f.stream);
  await turn();
  const firstCounts = f.track.rentakFrameCounts();
  assert.deepEqual(firstCounts, {received:3, drawn:1});
  assert.deepEqual(starts, [1, 3], "skip superseded frames but never decode an incomplete frame");
  f.body.enqueue(fourth.subarray(-3));
  for (let i = 5; i <= 12; i++) f.body.enqueue(part(Uint8Array.of(i)));
  await turn();
  assert.deepEqual(starts, [1, 3], "only one bitmap decode can be in flight");
  assert.deepEqual(f.track.rentakFrameCounts(), {received:12, drawn:1});
  assert.deepEqual(firstCounts, {received:3, drawn:1}, "previous snapshots stay independent");
  release();
  await turn();
  assert.deepEqual(starts, [1, 3, 12]);
  release();
  await turn();
  assert.deepEqual(f.draws.map(bytes => bytes[0]), [1, 3, 12]);
  assert.deepEqual(closes, starts);
  assert.deepEqual(f.track.rentakFrameCounts(), {received:12, drawn:3});
  f.track.stop();
  assert.equal(f.cancels(), 1);
});

test("unexpected end stops the delivered track and sends one disconnect event", async t => {
  const f = fixture(t);
  f.body.enqueue(part(encode("picture")));
  await openLaptopCamera(url);
  let count = 0;
  f.track.addEventListener("ended", () => { count++; f.track.stop(); });
  f.body.close();
  await turn();
  assert.equal(f.track.readyState, "ended");
  assert.equal(count, 1);
  assert.equal(f.requests[0].init.signal.aborted, true);
});

test("a complete first frame is delivered even when its response ends during decode", async t => {
  let release, closed = false;
  const f = fixture(t, {decode:() => new Promise(resolve => { release = resolve; })});
  const opening = openLaptopCamera(url);
  f.body.enqueue(part(encode("picture")));
  f.body.close();
  await turn();
  const ended = new Promise(resolve => f.track.addEventListener("ended", resolve, {once:true}));
  release({width:32, height:16, close() { closed = true; }});
  assert.equal(await opening, f.stream);
  await ended;
  assert.equal(f.track.readyState, "ended");
  assert.deepEqual(f.track.rentakFrameCounts(), {received:1, drawn:1});
  assert.equal(closed, true);
});

test("a decode error ends the live track and discards the waiting JPEG", async t => {
  let rejectDecode;
  let decodes = 0;
  const f = fixture(t, {decode:async () => {
    if (++decodes === 1) return {width:32, height:16, close() {}};
    return new Promise((_, reject) => { rejectDecode = reject; });
  }});
  f.body.enqueue(part(encode("picture")));
  await openLaptopCamera(url);
  const ended = new Promise(resolve => f.track.addEventListener("ended", resolve, {once:true}));
  f.body.enqueue(Buffer.concat([part(encode("corrupt")), part(encode("waiting"))]));
  await turn();
  assert.deepEqual(f.track.rentakFrameCounts(), {received:3, drawn:1});
  rejectDecode(new Error("Bad bitmap"));
  await ended;
  assert.equal(f.track.readyState, "ended");
  assert.equal(f.cancels(), 1);
  assert.equal(decodes, 2);
});

test("unbounded or malformed parts fail before any image reaches the canvas", async t => {
  for (const bytes of [header(99_000_000), encode("a".repeat(4097)),
    encode("--frame\r\nContent-Type: image/jpeg\r\n\r\n")]) {
    await t.test("refuses invalid header of " + bytes.length + " bytes", async t => {
      const f = fixture(t);
      f.body.enqueue(bytes);
      await assert.rejects(openLaptopCamera(url), /invalid MJPEG/);
      assert.equal(f.draws.length, 0);
      assert.equal(f.cancels(), 1);
    });
  }
});

test("startup and running frame deadlines close a stalled connection", async t => {
  for (const running of [false, true]) {
    await t.test(running ? "missing next frame" : "missing first frame", async t => {
      const f = fixture(t);
      t.mock.timers.enable({apis:["setTimeout"]});
      const opening = openLaptopCamera(url);
      if (running) {
        f.body.enqueue(part(encode("picture")));
        await opening;
        const ended = new Promise(resolve => f.track.addEventListener("ended", resolve, {once:true}));
        t.mock.timers.tick(11000);
        await ended;
      } else {
        const rejected = assert.rejects(opening, {name:"TimeoutError"});
        await turn();
        t.mock.timers.tick(22000);
        assert.equal(f.requests[0].init.signal.aborted, false, "Windows webcam warm-up can exceed 20 seconds");
        t.mock.timers.tick(54000);
        await rejected;
      }
      assert.equal(f.requests[0].init.signal.aborted, true);
      assert.equal(f.cancels(), 1);
    });
  }
});

test("pagehide or explicit abort during decoding rejects promptly and closes the late bitmap", async t => {
  for (const action of ["pagehide", "abort"]) {
    await t.test(action, async t => {
      let release, closed = false, decodes = 0;
      const f = fixture(t, {decode:() => new Promise(resolve => { decodes++; release = resolve; })});
      f.body.enqueue(Buffer.concat([part(encode("picture")), part(encode("waiting"))]));
      const controller = new AbortController();
      const rejected = assert.rejects(openLaptopCamera(url, {signal:controller.signal}), {name:"AbortError"});
      await turn();
      if (action === "abort") controller.abort();
      else window.dispatchEvent(new Event("pagehide"));
      await rejected;
      release({close() { closed = true; }});
      await turn();
      assert.equal(closed, true);
      assert.equal(decodes, 1);
      assert.equal(f.draws.length, 0);
      assert.equal(f.cancels(), 1);
    });
  }
});

test("proxy setup errors reach the caller while pairing credentials stay private", async t => {
  for (const message of ["This link has expired.", "Camera unavailable at " + url]) {
    await t.test(message.startsWith("This") ? "explanation" : "private address", async t => {
      fixture(t, {response:Response.json({error:message}, {status:404})});
      await assert.rejects(openLaptopCamera(url), error =>
        error.name === "NotReadableError" && !error.message.includes("0123456789012345678901") &&
        (message.startsWith("Camera") || error.message === message));
    });
  }
});

const busy = () => Response.json({code:"camera_busy", error:"Another viewer is connected."}, {status:409});

test("a camera_busy response on reopen backs off, then reads the first JPEG on the next request", async t => {
  const f = fixture(t, {responses:[busy()]});
  t.mock.timers.enable({apis:["setTimeout"]});
  f.body.enqueue(part(encode("picture")));
  const opening = openLaptopCamera(null);
  await turn();
  assert.equal(f.requests.length, 1, "wait before asking the occupied helper again");
  t.mock.timers.tick(5000);
  await turn();
  assert.equal(f.requests.length, 2);
  assert.equal(await opening, f.stream);
  assert.deepEqual(f.draws, [encode("picture")]);
  assert.deepEqual(f.requests.map(({init}) => JSON.parse(init.body)), [{configured:true}, {configured:true}]);
  f.track.stop();
});

test("cancelling while camera_busy is waiting prevents any subsequent request", async t => {
  const f = fixture(t, {responses:[busy()]});
  const controller = new AbortController();
  t.mock.timers.enable({apis:["setTimeout"]});
  const rejected = assert.rejects(openLaptopCamera(url, {signal:controller.signal}), {name:"AbortError"});
  await turn();
  assert.equal(f.requests.length, 1);
  controller.abort();
  await rejected;
  t.mock.timers.tick(80000);
  await turn();
  assert.equal(f.requests[0].init.signal.aborted, true);
  assert.equal(f.requests.length, 1);
});

test("an account conflict surfaces immediately even though it uses the same HTTP status as a busy camera", async t => {
  const response = Response.json({code:"account_conflict", error:"The active account changed."}, {status:409});
  const f = fixture(t, {responses:[response]});
  t.mock.timers.enable({apis:["setTimeout"]});
  const rejected = assert.rejects(openLaptopCamera(null), /active account changed/);
  await turn();
  t.mock.timers.tick(5000);
  await turn();
  assert.equal(f.requests.length, 1);
  await rejected;
});
