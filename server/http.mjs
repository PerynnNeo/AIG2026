import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw new ApiError(413, 'too_large', 'The request exceeds the size limit.');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new ApiError(413, 'too_large', 'The request exceeds the size limit.');
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream',
  '.data': 'application/octet-stream', '.task': 'application/octet-stream', '.bin': 'application/octet-stream',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip', '.md': 'text/plain; charset=utf-8'
};

function notFound() {
  return new ApiError(404, 'not_found', 'File not found.');
}

export async function serveStatic(req, res, publicDir, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    throw new ApiError(405, 'method', 'Use GET or HEAD.');
  }
  const parts = pathname.split('/').filter(Boolean);
  // Exclude hidden paths, NTFS alternate streams, separators, and Windows device names.
  if (parts.some(p => p.startsWith('.') || /[\\:<>"|?*\u0000-\u001f]/.test(p)
      || /[. ]$/.test(p) || /^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\.|$)/i.test(p))) throw notFound();
  if (pathname.endsWith('/')) parts.push('index.html');
  let file, info;
  try {
    const root = await realpath(publicDir);
    file = await realpath(path.join(root, ...parts));
    const relative = path.relative(root, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw notFound();
    info = await stat(file);
    if (!info.isFile()) throw notFound();
  } catch { throw notFound(); }
  const { size } = info;
  res.setHeader('Content-Type', types[path.extname(file).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  let start = 0, end = size - 1, code = 200;
  if (req.headers.range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(end, Number(m[2])) : end;
      if (start <= end && Number.isSafeInteger(start) && Number.isSafeInteger(end)) {
        code = 206;
        res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      }
    }
    if (code !== 206) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }
  }
  res.writeHead(code, { 'Content-Length': Math.max(0, end - start + 1) });
  if (req.method === 'HEAD' || !size) res.end();
  else await pipeline(createReadStream(file, { start, end }), res);
}
