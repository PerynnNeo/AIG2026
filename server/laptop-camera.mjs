import { get } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { ApiError, readBody } from './http.mjs';
import { parseLaptopCameraLink } from '../public/laptop-camera-link.js';

const invalidLink = () => new ApiError(400, 'camera_link', 'Paste the full stream link printed by laptop.py for a private Wi-Fi or Ethernet address.');
const unavailable = () => new ApiError(503, 'camera_unavailable', 'Could not reach the laptop camera. Check that laptop.py is running and the computers are on the same network.');
const streamType = 'multipart/x-mixed-replace; boundary=frame';

async function readSelection(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
    throw new ApiError(415, 'camera_content_type', 'Send the laptop camera link as JSON.');
  const bytes = await readBody(req, 1024);
  let body;
  try { body = JSON.parse(bytes.toString('utf8')); } catch { throw invalidLink(); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1) throw invalidLink();
  if (body.configured === true) return {configured:true};
  const address = parseLaptopCameraLink(body.url);
  if (!address) throw invalidLink();
  return {configured:false, address};
}

function checkResponse(source) {
  switch (source.statusCode) {
    case 200: break;
    case 404: throw new ApiError(404, 'camera_link_expired', 'This link has expired. Copy the current link from the laptop terminal.');
    case 409: throw new ApiError(409, 'camera_busy', 'Another viewer is connected. Close that viewer and try again.');
    case 503: throw new ApiError(503, 'camera_unavailable', 'The laptop could not open its camera. Check the laptop terminal and camera permissions.');
    default: throw new ApiError(502, 'camera_response', 'The laptop returned an unexpected response. Check the link printed by laptop.py.');
  }
  const type = source.headers['content-type'] || '';
  if (!/^multipart\/x-mixed-replace\s*;\s*boundary=(?:frame|"frame")$/.test(type) ||
      (source.headers['content-encoding'] && source.headers['content-encoding'] !== 'identity'))
    throw new ApiError(502, 'camera_format', 'The laptop did not return the expected MJPEG camera stream.');
}

export async function streamLaptopCamera(req, res, checkAccount, configuredCamera) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new ApiError(405, 'camera_method', 'Use POST to connect the laptop camera.');
  }
  const selection = await readSelection(req);
  const verify = () => checkAccount(selection.configured);
  verify();
  if (res.destroyed) return;
  const address = selection.configured ? configuredCamera : selection.address;
  // A direct numeric connection sends no browser credentials and follows no redirects.
  const camera = get({...address, agent:false, maxHeaderSize:4096, headers:{Accept:'multipart/x-mixed-replace'}});
  const stop = () => camera.destroy();
  res.once('close', stop);
  // laptop.py opens the physical webcam before it sends HTTP response headers.
  // A reachable Windows laptop can take over 20 seconds to produce its first frame.
  let startup = setTimeout(stop, 10_000).unref();
  let startupError;
  camera.once('socket', socket => {
    socket.once('connect', () => {
      clearTimeout(startup);
      startup = setTimeout(() => {
        startupError = new ApiError(504, 'camera_start_timeout', 'The laptop answered, but its webcam took too long to start. Check the camera in the laptop terminal and retry.');
        stop();
      }, 60_000).unref();
    });
  });
  let accountError;
  const session = setInterval(() => {
    try { verify(); }
    catch (error) { accountError = error; stop(); }
  }, 5_000).unref();
  try {
    const source = await new Promise((resolve, reject) => {
      camera.on('error', reject);
      camera.once('response', resolve);
    });
    clearTimeout(startup);
    verify();
    checkResponse(source);
    source.setTimeout(12_000, stop);
    res.writeHead(200, {'Content-Type':streamType, 'Cache-Control':'no-store, no-transform',
      'Cross-Origin-Resource-Policy':'same-origin'});
    res.flushHeaders();
    await pipeline(source, res);
  } catch (error) {
    throw accountError || startupError || (error instanceof ApiError ? error : unavailable());
  } finally {
    clearTimeout(startup);
    clearInterval(session);
    res.off('close', stop);
    stop();
  }
}
