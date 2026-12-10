import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ApiError, json, readBody } from './http.mjs';
import { decodeVisualWindow } from '../public/visual-decode.js';
import { readConversationCorpus } from '../public/conversation-corpus.js';

const SIDE = 88, VOCAB = 5049, MAX_FRAMES = 300;
const unavailable = () => new ApiError(503, 'reader_unavailable', 'The native reader is unavailable. The browser reader can continue on this device.');

// One bounded response at a time. Allocate the final output buffer once, even when
// the pipe splits a several-megabyte response into many small chunks.
async function* packets(stream) {
  let header = Buffer.alloc(8), body, metadataSize, offset = 0;
  for await (const chunk of stream) {
    let at = 0;
    while (at < chunk.length) {
      const target = body || header;
      const copied = chunk.copy(target, offset, at, at + target.length - offset);
      at += copied;
      offset += copied;
      if (offset < target.length) continue;
      offset = 0;
      if (!body) {
        metadataSize = header.readUInt32LE(0);
        const bytes = header.readUInt32LE(4);
        if (!metadataSize || metadataSize > 4096 || bytes > MAX_FRAMES*VOCAB*4) throw unavailable();
        body = Buffer.allocUnsafe(metadataSize + bytes);
      } else {
        yield {meta:JSON.parse(body.toString('utf8', 0, metadataSize)), bytes:body.subarray(metadataSize)};
        body = null;
      }
    }
  }
}

export function createNativeReader({project, directory, disabled = false, idleMs = 5*60_000, spawnWorker=spawn}) {
  const executable = path.join(directory, 'venv', ...(process.platform === 'win32' ? ['Scripts','python.exe'] : ['bin','python']));
  const script = path.join(project, 'scripts', 'native_reader.py');
  const model = path.join(directory, 'lipread_ctc.int8.onnx');
  const vocabulary = path.join(directory, 'tokens.json');
  const installed = () => !disabled && [executable, script, model, vocabulary].every(file => existsSync(file));
  let daemon, starting, info, occupied = false, idle;
  let decoderAssets;
  async function verifiedTokens() {
    const bytes = await readFile(vocabulary);
    if (createHash('sha256').update(bytes).digest('hex') !== '97f0f20cfebadaf51f7cdb9e7a26835fa0fbd6a956701434e899a4f9934d979c') throw unavailable();
    return bytes;
  }
  function loadDecoderAssets() {
    decoderAssets ??= Promise.all([verifiedTokens(), readFile(path.join(project,'public','models','conversation-tm1-v1.json'))])
      .then(([tokens, corpus]) => ({tokens:JSON.parse(tokens), corpus:readConversationCorpus(JSON.parse(corpus))}))
      .catch(error => { decoderAssets = null; throw error; });
    return decoderAssets;
  }

  function close(expected = daemon) {
    if (!expected || expected !== daemon) return;
    clearTimeout(idle);
    daemon = starting = info = null;
    expected.child.kill();
  }
  function scheduleIdle() {
    clearTimeout(idle);
    if (daemon) idle = setTimeout(close, idleMs, daemon).unref();
  }
  async function next(worker, timeout) {
    const timer = setTimeout(close, timeout, worker).unref();
    try {
      const packet = await worker.messages.next();
      if (packet.done || worker !== daemon) throw unavailable();
      return packet.value;
    } finally { clearTimeout(timer); }
  }
  function exchange(worker, details, bytes) {
    const metadata = Buffer.from(JSON.stringify(details));
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32LE(metadata.length); header.writeUInt32LE(bytes.length, 4);
    worker.child.stdin.write(header);
    worker.child.stdin.write(metadata);
    worker.child.stdin.write(bytes);
    return next(worker, 55_000);
  }
  function prepare() {
    if (!installed()) throw unavailable();
    if (starting) return starting;
    const child = spawnWorker(executable, ['-I', script, directory], {
      windowsHide:true, stdio:['pipe','pipe','ignore'],
      env: { ...Object.fromEntries(['PATH','SystemRoot','WINDIR','TEMP','TMP','HOME','LANG','LD_LIBRARY_PATH']
        .filter(key => process.env[key]).map(key => [key,process.env[key]])), PYTHONNOUSERSITE:'1' }
    });
    const worker = daemon = {child, messages:packets(child.stdout)};
    child.on('exit', () => close(worker));
    child.on('error', () => close(worker));
    child.stdin.on('error', () => close(worker));
    starting = next(worker, 45_000).then(({meta,bytes}) => {
      if (bytes.length || meta.backend !== 'native') throw unavailable();
      info = meta;
      scheduleIdle();
      return info;
    }).catch(() => { close(worker); throw unavailable(); });
    return starting;
  }
  async function handle(req, res, pathname, owner) {
    if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
      throw new ApiError(403,'reader_local','Use the reader on this computer.');
    if (pathname === '/api/reader/status' && req.method === 'GET') {
      json(res, 200, {available:installed(), ready:!!info, runtimeInfo:info}); return;
    }
    if (pathname === '/api/reader/prepare' && req.method === 'POST') {
      json(res, 200, {runtimeInfo:await prepare()}); scheduleIdle(); return;
    }
    if (pathname === '/api/reader/tokens' && req.method === 'GET') {
      if (!installed()) throw unavailable();
      const bytes = await verifiedTokens();
      res.writeHead(200, {'Content-Type':'application/json', 'Cache-Control':'no-store'}); res.end(bytes); return;
    }
    if (pathname !== '/api/reader/decode' || req.method !== 'POST') throw new ApiError(404,'reader_route','Unknown reader request.');
    if (!installed()) throw unavailable();
    const frames = Number(new URL(req.url, 'http://localhost').searchParams.get('frames'));
    const sequence = req.headers['x-rentak-sequence'] || '';
    if (!Number.isInteger(frames) || frames<2 || frames>MAX_FRAMES || !/^[a-zA-Z0-9_.-]{0,128}$/.test(sequence))
      throw new ApiError(400,'reader_shape','Send a valid grayscale mouth sequence.');
    if (req.headers['content-type'] !== 'application/octet-stream')
      throw new ApiError(415,'reader_type','Send binary grayscale mouth crops.');
    if (occupied) throw new ApiError(429,'reader_busy','Another local read is in progress.');
    occupied = true;
    let worker;
    const cancel = () => { if (worker && !res.writableEnded) close(worker); };
    res.once('close', cancel);
    try {
      const bytes = await readBody(req, frames*SIDE*SIDE);
      if (bytes.length !== frames*SIDE*SIDE) throw new ApiError(400,'reader_shape','The mouth sequence was incomplete.');
      await prepare();
      if (res.destroyed) return;
      worker = daemon;
      clearTimeout(idle);
      const scope = sequence ? createHash('sha256').update(owner+'\n'+sequence).digest('hex') : '';
      const attention = info.attention === true && req.headers['x-rentak-decode'] === 'attention';
      const packet = await exchange(worker, {sequence:scope, attention}, bytes);
      if (packet.bytes.length !== frames*VOCAB*4 || !Number.isFinite(packet.meta.modelMs)) throw unavailable();
      if (attention && !res.destroyed) {
        // Keep the encoder features in the worker. Both inference passes belong
        // to one authenticated request; a second client cannot replace them.
        const {tokens, corpus} = await loadDecoderAssets();
        const scores = new Float32Array(frames * VOCAB);
        new Uint8Array(scores.buffer).set(packet.bytes);
        const start = performance.now();
        const reading = await decodeVisualWindow(scores,[frames,VOCAB],tokens,{
          rerank:true, corpus, proposeReading:async candidates => {
            const reply = await exchange(worker,{op:'rescore'},Buffer.from(JSON.stringify(candidates)));
            return reply.meta.candidate;
          }
        });
        json(res,200,{reading, timing:{...packet.meta, finalDecodeMs:performance.now()-start}});
        return;
      }
      res.writeHead(200, {'Content-Type':'application/octet-stream','Cache-Control':'no-store',
        'Content-Length':packet.bytes.length,'X-Rentak-Metrics':JSON.stringify(packet.meta)});
      res.end(packet.bytes);
    } catch(error) {
      if (worker) close(worker);
      throw error instanceof ApiError ? error : unavailable();
    } finally {
      res.off('close', cancel);
      occupied = false;
      scheduleIdle();
    }
  }
  return {handle, close:() => close()};
}
