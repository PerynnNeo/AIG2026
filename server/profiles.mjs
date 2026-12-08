import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const fresh = () => randomBytes(32).toString('base64url');

export function localProfiles(dir) {
  const fileFor = owner => path.join(dir, owner + '.json');
  async function get(owner) {
    try { return JSON.parse(await readFile(fileFor(owner), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  async function put(owner, profile) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = fileFor(owner);
    const temp = file + '.' + fresh() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(profile), { mode: 0o600, flag: 'wx' });
      await rename(temp, file);
    } finally { await unlink(temp).catch(() => {}); }
  }
  async function remove(owner) {
    try { await unlink(fileFor(owner)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return { get, put, remove };
}
