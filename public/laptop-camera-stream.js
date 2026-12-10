import {accountHeaders} from "./account-api.js";

const maxHeader = 4096, maxFrame = 8 * 1024 * 1024;
const unreadable = message => new DOMException(message, "NotReadableError");
const cancelled = () => new DOMException("Laptop camera cancelled.", "AbortError");
const malformed = () => unreadable("The laptop camera sent an invalid MJPEG stream.");
const decoder = new TextDecoder("ascii");

function streamBoundary(contentType) {
  if (!/^multipart\/x-mixed-replace\s*;/i.test(contentType)) throw malformed();
  const match = /;\s*boundary\s*=\s*(?:"([^"\r\n]+)"|([^;\s]+))(?:\s*;|\s*$)/i.exec(contentType);
  const boundary = match?.[1] || match?.[2];
  if (!boundary || boundary.length > 70) throw malformed();
  return "--" + boundary;
}

function partLength(header, boundary) {
  const lines = decoder.decode(header).trim().split("\r\n");
  if (lines.shift() !== boundary) throw malformed();
  const lengths = lines.filter(line => /^content-length:/i.test(line));
  const match = lengths.length === 1 && /^content-length:\s*(\d+)\s*$/i.exec(lengths[0]);
  const length = match ? Number(match[1]) : 0;
  if (!length || length > maxFrame || !lines.some(line => /^content-type:\s*image\/jpeg\s*$/i.test(line))) throw malformed();
  return length;
}

// A browser read can split a header or carry several images. Consume each JPEG
// by its declared length so boundary-like bytes inside an image remain pixels.
async function* jpegFrames(reader, boundary) {
  const header = new Uint8Array(maxHeader);
  let headerSize = 0, frame = null, filled = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) return;
    let offset = 0;
    while (offset < value.length) {
      if (frame) {
        const size = Math.min(frame.length - filled, value.length - offset);
        frame.set(value.subarray(offset, offset + size), filled);
        offset += size;
        filled += size;
        if (filled === frame.length) {
          yield frame;
          frame = null;
          filled = 0;
        }
      } else {
        if (headerSize === maxHeader) throw malformed();
        header[headerSize++] = value[offset++];
        if (headerSize >= 4 && header[headerSize-4] === 13 && header[headerSize-3] === 10 &&
            header[headerSize-2] === 13 && header[headerSize-1] === 10) {
          frame = new Uint8Array(partLength(header.subarray(0, headerSize), boundary));
          headerSize = 0;
        }
      }
    }
  }
}

export async function openLaptopCamera(url, {signal, onStatus = () => {}} = {}) {
  if (signal?.aborted) throw cancelled();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", {alpha:false});
  if (!context || !canvas.captureStream || !globalThis.createImageBitmap)
    throw new DOMException("Use desktop Chrome or Edge to open the laptop camera.", "NotSupportedError");

  const connection = new AbortController();
  let deliver, fail;
  const ready = new Promise((resolve, reject) => { deliver = resolve; fail = reject; });
  let reader, stream, track, stopTrack, timer, stopped = false;
  let retryTimer, resumeRetry;
  let drawing, pendingFrame;
  let received = 0, drawn = 0;

  function close(error, notify = false) {
    if (stopped) return;
    stopped = true;
    pendingFrame = null;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    resumeRetry?.();
    signal?.removeEventListener("abort", cancel);
    window.removeEventListener("pagehide", cancel);
    connection.abort();
    reader?.cancel().catch(() => {});
    if (track) track.removeEventListener("ended", trackEnded);
    stopTrack?.();
    canvas.width = canvas.height = 0;
    if (error) fail(error);
    // MediaStreamTrack.stop() ends a track without firing its ended event.
    // Existing camera clients listen for ended to recover from a lost source.
    if (track && notify) track.dispatchEvent(new Event("ended"));
  }
  function cancel() { close(cancelled()); }
  function trackEnded() { close(unreadable("The laptop camera disconnected.")); }
  function receiveFailed(error) {
    close(error.name === "NotReadableError" ? error :
      unreadable("Could not read video from the laptop camera. Check the helper and reconnect."), true);
  }
  function watchFrames() {
    clearTimeout(timer);
    timer = setTimeout(() => close(new DOMException(track ? "The laptop camera stopped sending frames." :
      "The laptop camera did not send a picture in time. Check the helper on your laptop.", "TimeoutError"), true), track ? 10000 : 75000);
  }

  async function connect() {
    const request = {
      method:"POST", headers:accountHeaders({"Content-Type":"application/json"}),
      body:JSON.stringify(url === null ? {configured:true} : {url}),
      signal:connection.signal, cache:"no-store", credentials:"same-origin", redirect:"error"
    };
    // The helper accepts one viewer. Windows can still be releasing its
    // capture device when Live reopens it immediately after a camera test.
    const delays = [250, 500, 1000, 2000, 3000];
    for (let attempt = 0; !stopped; attempt++) {
      const response = await fetch("/api/camera/laptop", request);
      if (response.ok) return response;
      const body = await response.json().catch(() => null);
      if (stopped) return;
      if (response.status === 409 && body?.code === "camera_busy" && attempt < delays.length) {
        onStatus("Waiting for the laptop webcam to become free…");
        await new Promise(resolve => { resumeRetry = resolve; retryTimer = setTimeout(resolve, delays[attempt]); });
        resumeRetry = null;
        continue;
      }
      const message = typeof body?.error === "string" ? body.error : "";
      const token = typeof url === "string" && /\/([\w-]{22})\/stream\.mjpg$/.exec(url)?.[1];
      // Only show explanatory text from our proxy, never a connection URL.
      throw unreadable(message && message.length < 300 && !/https?:\/\//i.test(message) && !(token && message.includes(token)) ?
        message : "The laptop camera connection was refused. Check the helper and pairing address.");
    }
  }
  async function drawLatest(bytes) {
    try {
      while (bytes && !stopped) {
        const image = await createImageBitmap(new Blob([bytes], {type:"image/jpeg"}));
        try {
          if (stopped) return;
          if (!image.width || !image.height || image.width * image.height > 16777216) throw malformed();
          if (canvas.width !== image.width) canvas.width = image.width;
          if (canvas.height !== image.height) canvas.height = image.height;
          if (!stream) {
            stream = canvas.captureStream();
            track = stream.getVideoTracks()[0];
            if (!track) throw unreadable("The browser could not create a laptop camera video track.");
            track.rentakCameraLabel = "Laptop camera";
            track.rentakFrameCounts = () => ({received, drawn});
            stopTrack = track.stop.bind(track);
            track.stop = () => close();
            track.addEventListener("ended", trackEnded);
          }
          context.drawImage(image, 0, 0);
          drawn++;
          watchFrames();
          deliver(stream);
        } finally { image.close(); }
        bytes = pendingFrame;
        pendingFrame = null;
      }
    } catch (error) { receiveFailed(error); }
    finally { drawing = null; }
  }
  async function receive() {
    onStatus("Opening the webcam on your laptop. The first picture can take up to a minute…");
    const response = await connect();
    if (stopped) return;
    const boundary = streamBoundary(response.headers.get("Content-Type") || "");
    if (!response.body) throw malformed();
    reader = response.body.getReader();
    try {
      for await (const bytes of jpegFrames(reader, boundary)) {
        if (stopped) return;
        received++;
        // Keep reading while the bitmap decoder works. At camera speed an
        // older waiting JPEG has no value once a newer one is complete.
        if (drawing) pendingFrame = bytes;
        else drawing = drawLatest(bytes);
      }
      throw unreadable("The laptop camera disconnected.");
    } finally {
      reader.cancel().catch(() => {});
      reader.releaseLock();
      reader = null;
      // A short stream can finish before its first valid frame has decoded.
      if (!stopped && drawing) await drawing;
    }
  }

  signal?.addEventListener("abort", cancel, {once:true});
  window.addEventListener("pagehide", cancel, {once:true});
  watchFrames();
  receive().catch(receiveFailed);
  return ready;
}
