import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { ApiError, json, serveStatic } from './server/http.mjs';
import { localProfiles } from './server/profiles.mjs';
import { createVoiceService } from './server/elevenlabs.mjs';
import { createNativeReader } from './server/native-reader.mjs';
import { createAccounts } from './server/accounts.mjs';
import { streamLaptopCamera } from './server/laptop-camera.mjs';
import { parseLaptopCameraLink } from './public/laptop-camera-link.js';

const project = path.dirname(fileURLToPath(import.meta.url));

export function createRentakServer({
  publicDir = path.join(project, 'public'), stateDir = path.join(project, '.rentak'),
  apiKey = '', defaultVoice = '', fetchImpl = globalThis.fetch, initialVoiceConfig,
  laptopCameraUrl = '',
  nativeReader = createNativeReader({project, directory:path.join(stateDir,'native'), disabled:process.env.RENTAK_NATIVE === '0'})
} = {}) {
  const profileStore = localProfiles(stateDir);
  const configuredCamera = parseLaptopCameraLink(laptopCameraUrl);
  const accounts = createAccounts(stateDir, {laptopCameraConfigured:Boolean(configuredCamera)});
  let voice = createVoiceService({ apiKey, defaultVoice, profileStore, fetchImpl });
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    // Apply the same policy to the controller, Audience tab and module workers.
    // Credentialless permits public CDN subresources without forwarding cookies.
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy','credentialless');
    try {
      const port = req.socket.localPort;
      const allowed = ['127.0.0.1', 'localhost', '[::1]'].map(host => port === 80 ? host : host + ':' + port);
      const host = req.headers.host?.toLowerCase();
      if (!allowed.includes(host)) throw new ApiError(403, 'host', 'Open Rentak directly on this computer using its localhost URL.');
      const rawPath = (req.url || '/').split('?')[0];
      if (!rawPath.startsWith('/') || rawPath.startsWith('//')) throw new ApiError(400, 'invalid_path', 'Invalid request path.');
      let pathname;
      try { pathname = decodeURIComponent(rawPath); }
      catch { throw new ApiError(400, 'invalid_path', 'Invalid request path.'); }
      if (pathname.startsWith('/api/')) {
        const origin = req.headers.origin;
        const mutation = req.method !== 'GET' && req.method !== 'HEAD';
        if (req.headers['sec-fetch-site'] === 'cross-site' || (mutation || origin !== undefined) && origin !== 'http://' + host) {
          throw new ApiError(403, 'origin', 'Local requests must come from this Rentak page.');
        }
        if (pathname.startsWith('/api/account/')) { await accounts.handle(req,res,pathname); return; }
        if (pathname === '/api/camera/laptop') {
          const checkAccount = useConfigured => {
            const owner = accounts.requireAccount(req, {expected:true});
            if (useConfigured && !accounts.hasLaptopCamera(owner.id))
              throw new ApiError(404, 'camera_not_configured', 'There is no configured laptop camera for this account.');
          };
          checkAccount();
          await streamLaptopCamera(req, res, checkAccount, configuredCamera);
          return;
        }
        if (pathname.startsWith('/api/reader/')) {
          const owner = accounts.requireAccount(req);
          await nativeReader.handle(req,res,pathname,owner.id); return;
        }
        const currentVoiceOwner = () => accounts.requireAccount(req,{complete:true,expected:true});
        const owner = currentVoiceOwner();
        // A first-time user can save a key and click Check status in the running app.
        // Once configured, a server restart is required for account changes.
        if (!apiKey && initialVoiceConfig) {
          const config = initialVoiceConfig();
          if (config.apiKey) {
            apiKey = config.apiKey;
            voice = createVoiceService({ apiKey, defaultVoice: config.defaultVoice, profileStore, fetchImpl });
          }
        }
        await voice(req, res, pathname, owner.id, accounts.isFirst(owner.id), currentVoiceOwner);
      } else {
        // Static serving accepts Windows' case-insensitive paths and repeated
        // path separators. Apply the account gate to the same effective name.
        const page = '/' + pathname.split('/').filter(Boolean).join('/').toLowerCase();
        if (page === '/account-context.js') {
          if (!['GET','HEAD'].includes(req.method)) throw new ApiError(405,'method','Use GET or HEAD.');
          const data = JSON.stringify(accounts.account(req)).replaceAll('<','\\u003c');
          res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-store',
            'Cross-Origin-Resource-Policy':'same-origin'});
          res.end(req.method === 'HEAD' ? undefined : 'globalThis.rentakAccount = '+data+';'); return;
        }
        if (pathname.endsWith('/') || page.endsWith('.html')) {
          res.setHeader('Cache-Control','no-store');
          if (page !== '/onboarding.html' && !accounts.account(req)?.completed) {
            const requestedPage = page === '/' ? '/index.html' : page;
            const next = requestedPage !== '/sentence.html' && /^\/[a-z0-9-]+\.html$/.test(requestedPage) ? requestedPage : '/live.html';
            res.writeHead(302,{Location:'/onboarding.html?next='+encodeURIComponent(next)});
            res.end(); return;
          }
          if (page === '/sentence.html' && ['GET','HEAD'].includes(req.method)) {
            res.writeHead(302,{Location:'/live.html'});
            res.end(); return;
          }
        }
        await serveStatic(req, res, publicDir, pathname);
      }
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      json(res, error instanceof ApiError ? error.status : 500,
        error instanceof ApiError ? { code: error.code, error: error.message } : { code: 'internal_error', error: 'The local server could not complete the request.' });
    }
  });
  server.requestTimeout = 120000;
  server.on('close', () => {nativeReader.close();accounts.close();});
  server.headersTimeout = 30000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.loadEnvFile(path.join(project, '.env')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  const app = createRentakServer({
    laptopCameraUrl:process.env.RENTAK_LAPTOP_CAMERA_URL,
    apiKey: process.env.ELEVENLABS_API_KEY?.trim(), defaultVoice: process.env.ELEVENLABS_VOICE_ID?.trim(),
    initialVoiceConfig() {
      let file = {};
      try { file = parseEnv(readFileSync(path.join(project, '.env'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { apiKey:file.ELEVENLABS_API_KEY?.trim(), defaultVoice:(file.ELEVENLABS_VOICE_ID || process.env.ELEVENLABS_VOICE_ID || '').trim() };
    }
  });
  app.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? 'Port is in use. Set PORT in .env to an available port.' : 'The Rentak server could not start.');
    process.exitCode = 1;
  });
  app.listen(port, '127.0.0.1', () => console.log('Rentak is ready at http://127.0.0.1:' + port));
}
