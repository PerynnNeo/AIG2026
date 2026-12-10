import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { ApiError, json, readBody } from './http.mjs';
import { ONBOARDING_STEPS } from '../public/onboarding-plan.js';
import { validSignature } from '../public/live-learning.js';

const derive = promisify(scrypt);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sessionSeconds = 30 * 24 * 60 * 60;
const conflict = message => new ApiError(409, 'account_conflict', message);
const loginNeeded = () => new ApiError(401, 'sign_in_required', 'Sign in to your Rentak account.');
const invalidTake = message => new ApiError(400, 'invalid_take', message);
const cookieName = req => 'rentak_account_' + req.socket.localPort;

function tokenHash(req) {
  const prefix = cookieName(req) + '=';
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(prefix));
  const token = cookie?.slice(prefix.length);
  return /^[\w-]{43}$/.test(token || '') ? hash(token) : null;
}

function setSession(req, res, token) {
  res.setHeader('Set-Cookie', cookieName(req) + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + (token ? sessionSeconds : 0));
}

async function payload(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
    throw new ApiError(415, 'content_type', 'Send a JSON request.');
  const bytes = await readBody(req, 8192);
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new ApiError(400, 'invalid_json', 'The request could not be read.');
}

export function createAccounts(stateDir, {laptopCameraConfigured=false} = {}) {
  let database, pendingPasswords = 0, attempts = [];
  const isFirst = id => db().prepare('SELECT id FROM accounts ORDER BY rowid LIMIT 1').get()?.id === id;
  const hasLaptopCamera = id => laptopCameraConfigured && isFirst(id);

  function publicAccount(row) {
    if (!row) return null;
    return {id:row.id, username:row.username, completed:row.mode !== null, mode:row.mode,
      completedSteps:row.progress, totalSteps:ONBOARDING_STEPS.length,
      ...(hasLaptopCamera(row.id) ? {configuredLaptopCamera:true} : {})};
  }
  function db() {
    if (database) return database;
    const dir = path.join(stateDir, 'accounts');
    mkdirSync(dir, {recursive:true, mode:0o700});
    const filename = path.join(dir, 'accounts.db'), opened = new DatabaseSync(filename);
    try {
      chmodSync(filename, 0o600);
      opened.exec(`
        PRAGMA busy_timeout=4000;
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY, username TEXT NOT NULL, login TEXT NOT NULL UNIQUE,
          salt BLOB NOT NULL, verifier BLOB NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
          mode TEXT CHECK(mode IS NULL OR mode IN ('typing','calibrated'))
        );
        CREATE TABLE IF NOT EXISTS sessions (
          digest TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS takes (
          account TEXT NOT NULL REFERENCES accounts(id), step TEXT NOT NULL,
          signature TEXT NOT NULL, PRIMARY KEY(account,step), UNIQUE(account,signature)
        );
      `);
      database = opened;
      return database;
    } catch (e) { opened.close(); throw e; }
  }

  function transaction(operation) {
    const sql = db();
    sql.exec('BEGIN IMMEDIATE');
    try { const result = operation(sql); sql.exec('COMMIT'); return result; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  }

  function identify(req) {
    const digest = tokenHash(req);
    if (!digest) return null;
    return db().prepare('SELECT a.id,a.username,a.mode,a.progress FROM sessions s JOIN accounts a ON a.id=s.account WHERE s.digest=? AND s.expires>?')
      .get(digest, Date.now()) || null;
  }
  function requireAccount(req, {expected=false, complete=false} = {}) {
    const account = identify(req);
    if (!account) throw loginNeeded();
    const supplied = req.headers['x-rentak-account'];
    if ((expected || supplied !== undefined) && supplied !== account.id)
      throw conflict('The signed-in account changed. Refresh this page before continuing.');
    if (complete && !account.mode) throw new ApiError(403, 'setup_required', 'Finish setup before using Rentak.');
    return account;
  }

  async function authenticate(req, res, register) {
    const {username, password} = await payload(req);
    const name = typeof username === 'string' ? username.normalize('NFKC').trim() : '';
    if (name.length < 2 || name.length > 32 || !/^[\p{L}\p{N} _.-]+$/u.test(name) || !/[\p{L}\p{N}]/u.test(name))
      throw new ApiError(400, 'username', 'Use a username of 2–32 characters with at least one letter or number.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128)
      throw new ApiError(400, 'password', 'Use a password of 8–128 characters.');
    if (identify(req)) throw conflict('Sign out before choosing another account.');
    const now = Date.now();
    attempts = attempts.filter(at => at > now - 60_000);
    if (pendingPasswords >= 4 || attempts.length >= 40)
      throw new ApiError(429, 'try_later', 'Too many sign-in attempts. Try again in a minute.');
    attempts.push(now); pendingPasswords++;
    try {
      const login = name.toLowerCase();
      const found = db().prepare('SELECT id,salt,verifier FROM accounts WHERE login=?').get(login);
      const salt = register || !found ? randomBytes(16) : found.salt;
      const verifier = await derive(password, salt, 64, {N:32768, r:8, p:1, maxmem:64*1024*1024});
      if (!register && (!found || !timingSafeEqual(verifier, found.verifier)))
        throw new ApiError(401, 'bad_credentials', 'Check your username and password.');
      const token = randomBytes(32).toString('base64url');
      const account = transaction(sql => {
        let id = found?.id;
        if (register) {
          if (sql.prepare('SELECT 1 FROM accounts WHERE login=?').get(login))
            throw conflict('This username is already in use.');
          id = randomUUID();
          sql.prepare('INSERT INTO accounts(id,username,login,salt,verifier) VALUES(?,?,?,?,?)').run(id,name,login,salt,verifier);
        }
        sql.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
        sql.prepare('INSERT INTO sessions(digest,account,expires) VALUES(?,?,?)').run(hash(token),id,Date.now()+sessionSeconds*1000);
        return publicAccount(sql.prepare('SELECT id,username,mode,progress FROM accounts WHERE id=?').get(id));
      });
      setSession(req,res,token);
      json(res,register?201:200,{account});
    } finally { pendingPasswords--; }
  }

  function saveTake(sql, account, body) {
    const step = ONBOARDING_STEPS.find(s => s.id === body.stepId);
    if (!step || body.confirmed !== true || !validSignature(body.signature))
      throw invalidTake('Confirm a new usable reading of the displayed prompt.');
    const {version,span,strength,features} = body.signature;
    const signature = JSON.stringify({version,span,strength,features});
    const existing = sql.prepare('SELECT signature FROM takes WHERE account=? AND step=?').get(account.id,step.id);
    if (existing?.signature === signature) return;
    if (existing || ONBOARDING_STEPS[account.progress]?.id !== step.id)
      throw conflict('This step has changed. Resume at the next unconfirmed reading.');
    if (sql.prepare('SELECT 1 FROM takes WHERE account=? AND signature=?').get(account.id,signature))
      throw invalidTake('Make a fresh recording for each reading.');
    sql.prepare('INSERT INTO takes VALUES(?,?,?)').run(account.id,step.id,signature);
    const progress = account.progress + 1;
    sql.prepare('UPDATE accounts SET progress=?,mode=? WHERE id=?')
      .run(progress,progress === ONBOARDING_STEPS.length ? 'calibrated' : account.mode,account.id);
  }

  async function handle(req, res, pathname) {
    const path = pathname.slice('/api/account/'.length);
    if (path === 'session' && req.method === 'GET') {
      json(res,200,{account:publicAccount(identify(req))}); return;
    }
    if (['register','login'].includes(path) && req.method === 'POST') {
      await authenticate(req,res,path === 'register'); return;
    }
    if (path === 'calibration' && req.method === 'GET') {
      const account = requireAccount(req);
      const rows = db().prepare('SELECT step,signature FROM takes WHERE account=?').all(account.id);
      const byId = new Map(rows.map(row => [row.step,row.signature]));
      const samples = ONBOARDING_STEPS.filter(step=>byId.has(step.id)).map(step=>({
        id:step.id, text:step.text, signature:JSON.parse(byId.get(step.id))
      }));
      json(res,200,{account:publicAccount(account),samples}); return;
    }
    const writeTake = path === 'calibration' && req.method === 'POST';
    const clearAll = path === 'calibration' && req.method === 'DELETE';
    const forget = req.method === 'DELETE' && ONBOARDING_STEPS.find(step => path === 'calibration/'+step.id);
    const logout = path === 'logout' && req.method === 'POST';
    const typing = path === 'typing' && req.method === 'POST';
    if (!writeTake && !clearAll && !forget && !logout && !typing)
      throw new ApiError(404,'not_found','Unknown account operation.');
    requireAccount(req, {expected:true});
    const body = writeTake ? await payload(req) : null;
    const account = transaction(sql => {
      // Resolve and validate the cookie AFTER receiving the entire request and
      // inside the write transaction. A sign-out invalidates outstanding saves.
      const current = requireAccount(req, {expected:true});
      if (logout) { sql.prepare('DELETE FROM sessions WHERE digest=?').run(tokenHash(req)); return null; }
      if (writeTake) saveTake(sql,current,body);
      if (typing && !current.mode) sql.prepare("UPDATE accounts SET mode='typing' WHERE id=?").run(current.id);
      if (clearAll) {
        sql.prepare('DELETE FROM takes WHERE account=?').run(current.id);
        sql.prepare("UPDATE accounts SET mode='typing',progress=0 WHERE id=?").run(current.id);
      }
      if (forget) sql.prepare('DELETE FROM takes WHERE account=? AND step=?').run(current.id,forget.id);
      return publicAccount(identify(req));
    });
    if (logout) setSession(req,res,'');
    json(res,200,{account});
  }

  return {handle, requireAccount, account:req=>publicAccount(identify(req)), isFirst, hasLaptopCamera,
    close(){database?.close();database=undefined;}};
}
