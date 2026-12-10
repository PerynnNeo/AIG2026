import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { ApiError, json, readBody } from './http.mjs';
import { ALL_READING_IDS, CURRENT_PLAN_VERSION, stepsForAccount } from '../public/onboarding-plan.js';
import { validSignature } from '../public/live-learning.js';

const derive = promisify(scrypt);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sessionSeconds = 30 * 24 * 60 * 60;
const conflict = message => new ApiError(409, 'account_conflict', message);
const loginNeeded = () => new ApiError(401, 'sign_in_required', 'Sign in to your Rentak account.');
const invalidTake = message => new ApiError(400, 'invalid_take', message);
const personalTakePath = /^calibration\/(personal-[a-f0-9-]{36}-[12])$/;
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

function personalState(sql, owner) {
  const phrase = sql.prepare('SELECT id,text FROM personal_phrases WHERE account=?').get(owner);
  if (!phrase) return null;
  const ids = [1,2].map(take => 'personal-'+phrase.id+'-'+take);
  const samples = sql.prepare('SELECT step,signature FROM takes WHERE account=? AND step IN (?,?) ORDER BY step')
    .all(owner,...ids).map(row => ({id:row.step,text:phrase.text,signature:JSON.parse(row.signature)}));
  const next = ids.findIndex(id => !samples.some(s => s.id === id));
  return {...phrase,samples,nextTake:next < 0 ? null : next+1};
}

function serializeSignature(value) {
  if (!validSignature(value)) throw invalidTake('Record a usable reading before saving.');
  const {version,span,strength,features} = value;
  return JSON.stringify({version,span,strength,features});
}

function insertTake(sql, owner, id, signature) {
  if (sql.prepare('SELECT 1 FROM takes WHERE account=? AND signature=?').get(owner,signature))
    throw invalidTake('Make a fresh recording for each reading.');
  sql.prepare('INSERT INTO takes(account,step,signature) VALUES(?,?,?)').run(owner,id,signature);
}

export function createAccounts(stateDir, {laptopCameraConfigured=false} = {}) {
  let database, pendingPasswords = 0, attempts = [];
  const isFirst = id => db().prepare("SELECT id FROM accounts WHERE login NOT LIKE 'guest:%' ORDER BY rowid LIMIT 1").get()?.id === id;
  const hasLaptopCamera = id => laptopCameraConfigured && isFirst(id);

  function publicAccount(row) {
    if (!row) return null;
    return {id:row.id, username:row.username, completed:row.mode !== null, mode:row.mode,
      completedSteps:row.progress, planVersion:row.planVersion, totalSteps:stepsForAccount(row).length,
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
          planVersion INTEGER NOT NULL DEFAULT 1,
          mode TEXT CHECK(mode IS NULL OR mode IN ('typing','calibrated'))
        );
        CREATE TABLE IF NOT EXISTS sessions (
          digest TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS takes (
          account TEXT NOT NULL REFERENCES accounts(id), step TEXT NOT NULL,
          signature TEXT NOT NULL, PRIMARY KEY(account,step), UNIQUE(account,signature)
        );
        CREATE TABLE IF NOT EXISTS personal_phrases (
          account TEXT PRIMARY KEY REFERENCES accounts(id), id TEXT NOT NULL UNIQUE, text TEXT NOT NULL
        );
      `);
      // Existing progress is an index into the old plan. Keep its first 18
      // slots intact even if individual saved examples have been removed.
      opened.exec('BEGIN IMMEDIATE');
      if (!opened.prepare("PRAGMA table_info(accounts)").all().some(column => column.name === 'planVersion')) {
        opened.exec('ALTER TABLE accounts ADD COLUMN planVersion INTEGER NOT NULL DEFAULT 1');
        opened.prepare('UPDATE accounts SET planVersion=? WHERE progress=0').run(CURRENT_PLAN_VERSION);
      }
      if (opened.prepare('PRAGMA user_version').get().user_version === 0) {
        // Preserve the former 56-reading ending once its second number round has begun.
        opened.exec('UPDATE accounts SET planVersion=-planVersion WHERE planVersion BETWEEN 1 AND 4 AND progress>53');
        opened.prepare('UPDATE accounts SET planVersion=? WHERE planVersion=5 AND progress=0').run(CURRENT_PLAN_VERSION);
        opened.exec('PRAGMA user_version=1');
      }
      opened.exec('COMMIT');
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
    return db().prepare('SELECT a.id,a.username,a.mode,a.progress,a.planVersion FROM sessions s JOIN accounts a ON a.id=s.account WHERE s.digest=? AND s.expires>?')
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
          sql.prepare('INSERT INTO accounts(id,username,login,salt,verifier,planVersion) VALUES(?,?,?,?,?,?)').run(id,name,login,salt,verifier,CURRENT_PLAN_VERSION);
        }
        sql.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
        sql.prepare('INSERT INTO sessions(digest,account,expires) VALUES(?,?,?)').run(hash(token),id,Date.now()+sessionSeconds*1000);
        return publicAccount(sql.prepare('SELECT id,username,mode,progress,planVersion FROM accounts WHERE id=?').get(id));
      });
      setSession(req,res,token);
      json(res,register?201:200,{account});
    } finally { pendingPasswords--; }
  }

  function saveTake(sql, account, body) {
    const plan = stepsForAccount(account);
    const step = plan.find(s => s.id === body.stepId);
    if (!step || body.confirmed !== true)
      throw invalidTake('Confirm a new usable reading of the displayed prompt.');
    const signature = serializeSignature(body.signature);
    const existing = sql.prepare('SELECT signature FROM takes WHERE account=? AND step=?').get(account.id,step.id);
    if (existing?.signature === signature) return;
    if (existing || plan[account.progress]?.id !== step.id)
      throw conflict('This step has changed. Resume at the next unconfirmed reading.');
    insertTake(sql,account.id,step.id,signature);
    const progress = account.progress + 1;
    sql.prepare('UPDATE accounts SET progress=?,mode=? WHERE id=?')
      .run(progress,progress === plan.length ? 'calibrated' : account.mode,account.id);
  }

  async function personalRequest(req,res,route) {
    if (route === 'personal-phrase' && req.method === 'GET') {
      const account = requireAccount(req);
      json(res,200,{account:publicAccount(account),phrase:personalState(db(),account.id)});
      return;
    }
    const remove = route === 'personal-phrase' && req.method === 'DELETE';
    if (req.method !== 'POST' && !remove) throw new ApiError(405,'method','Unsupported phrase operation.');
    requireAccount(req,{expected:true});
    const body = await payload(req);
    const result = transaction(sql => {
      const account = requireAccount(req,{expected:true});
      const owner = account.id, phrase = personalState(sql,owner);
      if (route === 'personal-phrase' && !remove) {
        const text = typeof body.text === 'string' ? body.text.normalize('NFKC').trim().replace(/\s+/gu,' ') : '';
        if (text.length > 280 || !/[\p{L}\p{N}]/u.test(text))
          throw invalidTake('Enter a phrase of up to 280 characters with at least one letter or number.');
        if (phrase && phrase.text !== text) throw conflict('Remove your current phrase before choosing a different one.');
        if (!phrase) sql.prepare('INSERT INTO personal_phrases(account,id,text) VALUES(?,?,?)').run(owner,randomUUID(),text);
      } else {
        if (typeof body.phraseId !== 'string' || (!phrase && !remove) || (phrase && phrase.id !== body.phraseId))
          throw conflict('Your saved phrase changed. Reopen personal phrase setup.');
        if (remove) {
          if (phrase) {
            sql.prepare('DELETE FROM takes WHERE account=? AND step IN (?,?)')
              .run(owner,'personal-'+phrase.id+'-1','personal-'+phrase.id+'-2');
            sql.prepare('DELETE FROM personal_phrases WHERE account=?').run(owner);
          }
        } else {
          if (body.confirmed !== true || ![1,2].includes(body.take)) throw invalidTake('Confirm one of the two teaching readings.');
          const signature = serializeSignature(body.signature);
          const id = 'personal-'+phrase.id+'-'+body.take;
          const existing = phrase.samples.find(s => s.id===id);
          if (existing) {
            if (JSON.stringify(existing.signature)!==signature) throw conflict('This reading has already been saved.');
          } else {
            if (body.take!==phrase.nextTake) throw conflict('Save the next reading in order.');
            insertTake(sql,owner,id,signature);
          }
        }
      }
      return {account:publicAccount(account),phrase:personalState(sql,owner)};
    });
    json(res,200,result);
  }

  async function handle(req, res, pathname) {
    const path = pathname.slice('/api/account/'.length);
    if (path === 'session' && req.method === 'GET') {
      json(res,200,{account:publicAccount(identify(req))}); return;
    }
    if (['register','login'].includes(path) && req.method === 'POST') {
      await authenticate(req,res,path === 'register'); return;
    }
    if (path === 'guest' && req.method === 'POST') {
      if (identify(req)) throw conflict('Sign out before starting a guest session.');
      const token = randomBytes(32).toString('base64url');
      const id = randomUUID();
      transaction(sql => {
        // The colon keeps guest logins outside the registered username alphabet.
        sql.prepare('INSERT INTO accounts(id,username,login,salt,verifier,planVersion) VALUES(?,?,?,?,?,?)')
          .run(id,'Guest','guest:'+id,Buffer.alloc(0),Buffer.alloc(0),CURRENT_PLAN_VERSION);
        sql.prepare('INSERT INTO sessions(digest,account,expires) VALUES(?,?,?)')
          .run(hash(token),id,Date.now()+sessionSeconds*1000);
      });
      setSession(req,res,token);
      json(res,201,{account:publicAccount({id,username:'Guest',mode:null,progress:0,planVersion:CURRENT_PLAN_VERSION})}); return;
    }
    if (path === 'personal-phrase' || path === 'personal-take') {
      await personalRequest(req,res,path); return;
    }
    if (path === 'calibration' && req.method === 'GET') {
      const account = requireAccount(req);
      const rows = db().prepare('SELECT step,signature FROM takes WHERE account=?').all(account.id);
      const byId = new Map(rows.map(row => [row.step,row.signature]));
      const samples = stepsForAccount(account).filter(step=>byId.has(step.id)).map(step=>({
        id:step.id, text:step.text, signature:JSON.parse(byId.get(step.id))
      }));
      samples.push(...(personalState(db(),account.id)?.samples || []));
      json(res,200,{account:publicAccount(account),samples}); return;
    }
    const writeTake = path === 'calibration' && req.method === 'POST';
    const clearAll = path === 'calibration' && req.method === 'DELETE';
    const readingId = path.startsWith('calibration/') && path.slice('calibration/'.length);
    const forget = req.method === 'DELETE' && (ALL_READING_IDS.has(readingId) ? readingId : path.match(personalTakePath)?.[1]);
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
        sql.prepare('DELETE FROM personal_phrases WHERE account=?').run(current.id);
        sql.prepare("UPDATE accounts SET mode='typing',progress=0,planVersion=? WHERE id=?").run(CURRENT_PLAN_VERSION,current.id);
      }
      if (forget) sql.prepare('DELETE FROM takes WHERE account=? AND step=?').run(current.id,forget);
      return publicAccount(identify(req));
    });
    if (logout) setSession(req,res,'');
    json(res,200,{account});
  }

  return {handle, requireAccount, account:req=>publicAccount(identify(req)),
    isFirst, hasLaptopCamera,
    close(){database?.close();database=undefined;}};
}
