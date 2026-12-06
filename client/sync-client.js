#!/usr/bin/env node
/**
 * SyncVault desktop sync client – two-way sync between a local folder and the server
 * (the "OneDrive app in the system tray" part of the project).
 *
 *   node client/sync-client.js <folder> [--server http://localhost:4000] [--device laptop] [--watch]
 *
 * How it decides what to do (per file), using a local state file that remembers the
 * version + content hash we last agreed on with the server:
 *
 *   local changed?  server changed?   action
 *   --------------  ---------------   ---------------------------------------------
 *   no              no                nothing
 *   yes             no                push (delta upload – only new chunks travel)
 *   no              yes               pull
 *   yes             yes               push with old baseVersion -> server keeps both
 *                                     (conflicted copy), then pull everything
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { chunkAndHash } from '../public/chunker.js';

const args = process.argv.slice(2);
const folder = args.find((a) => !a.startsWith('--'));
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const SERVER = opt('server', 'http://localhost:4000').replace(/\/$/, '');
const DEVICE = opt('device', os.hostname());
const WATCH = args.includes('--watch');
const STATE_FILE = '.syncvault-state.json';

if (!folder) {
  console.log('usage: node client/sync-client.js <folder> [--server URL] [--device NAME] [--watch]');
  process.exit(1);
}
const ROOT = path.resolve(folder);
fs.mkdirSync(ROOT, { recursive: true });

const sha256 = async (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fileHashOf = (chunks) => crypto.createHash('sha256').update(chunks.map((c) => c.hash).join('')).digest('hex');
const log = (icon, msg) => console.log(`${new Date().toLocaleTimeString()}  ${icon}  ${msg}`);

async function api(method, url, body, raw = false) {
  const res = await fetch(SERVER + url, {
    method,
    headers: body && !raw ? { 'Content-Type': 'application/json' } : undefined,
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, STATE_FILE), 'utf8')); } catch { return { files: {} }; }
}
function saveState(state) {
  fs.writeFileSync(path.join(ROOT, STATE_FILE), JSON.stringify(state, null, 2));
}

async function walk(dir, base = '') {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (e.name === STATE_FILE || e.name.startsWith('.')) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(path.join(dir, e.name), rel)));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** Retry with exponential backoff – network blips should not kill a sync. */
async function withRetry(fn, attempts = 4) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (err) {
      if (i >= attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 300 * 2 ** i));
    }
  }
}

async function push(rel, data, chunks, baseVersion) {
  const { uploadId, missing, reused, uniqueChunks } = await (await api('POST', '/api/uploads', {
    path: rel, chunks: chunks.map(({ hash, size }) => ({ hash, size })), baseVersion, device: DEVICE,
  })).json();
  const byHash = new Map(chunks.map((c) => [c.hash, c]));
  for (const h of missing) {
    const c = byHash.get(h);
    await withRetry(() => api('PUT', `/api/uploads/${uploadId}/chunks/${h}`, data.subarray(c.offset, c.offset + c.size), true));
  }
  const result = await (await api('POST', `/api/uploads/${uploadId}/commit`)).json();
  const pct = uniqueChunks ? Math.round((reused / uniqueChunks) * 100) : 0;
  log('⬆', `${rel}  (${missing.length} new chunk(s), ${pct}% reused)`);
  return result;
}

async function pull(file) {
  const res = await api('GET', `/api/files/${file.id}/content`);
  const buf = Buffer.from(await res.arrayBuffer());
  const dest = path.join(ROOT, ...file.path.split('/'));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.syncvault-tmp`;
  await fsp.writeFile(tmp, buf);
  await fsp.rename(tmp, dest); // atomic replace
  log('⬇', `${file.path}  (v${file.version})`);
  return buf;
}

let running = false;
async function syncOnce() {
  if (running) return;
  running = true;
  try {
    const state = loadState();
    const remote = await (await api('GET', '/api/files')).json();
    const remoteByPath = new Map(remote.map((f) => [f.path, f]));
    const localPaths = await walk(ROOT);
    let pulledConflict = false;

    // 1) local -> server
    for (const rel of localPaths) {
      const data = new Uint8Array(await fsp.readFile(path.join(ROOT, ...rel.split('/'))));
      const chunks = await chunkAndHash(data, sha256);
      const hash = fileHashOf(chunks);
      const known = state.files[rel];
      const r = remoteByPath.get(rel);
      if (known && known.hash === hash) continue; // unchanged locally
      if (!known && r && r.hash === hash) { state.files[rel] = { version: r.version, hash }; continue; }
      const result = await push(rel, data, chunks, known ? known.version : null);
      if (result.conflict) {
        log('⚠', `conflict on ${rel} – your edit was saved as "${result.conflict.copyPath}"`);
        pulledConflict = true;
        delete state.files[rel]; // force a fresh pull of the server version below
      } else {
        state.files[rel] = { version: result.file.version, hash: result.file.hash };
        remoteByPath.set(rel, result.file);
      }
    }

    // 2) local deletions -> server recycle bin
    const localSet = new Set(localPaths);
    for (const rel of Object.keys(state.files)) {
      if (!localSet.has(rel) && remoteByPath.has(rel)) {
        await api('DELETE', `/api/files/${remoteByPath.get(rel).id}`);
        log('🗑', `${rel} moved to recycle bin`);
        remoteByPath.delete(rel);
        delete state.files[rel];
      }
    }

    // 3) server -> local
    const latest = pulledConflict ? await (await api('GET', '/api/files')).json() : [...remoteByPath.values()];
    for (const f of latest) {
      const known = state.files[f.path];
      if (known && known.version >= f.version && known.hash === f.hash) continue;
      await pull(f);
      state.files[f.path] = { version: f.version, hash: f.hash };
    }
    saveState(state);
  } catch (err) {
    log('✖', err.message);
  } finally {
    running = false;
  }
}

log('☁', `Syncing ${ROOT} <-> ${SERVER} as device "${DEVICE}"`);
await syncOnce();
if (WATCH) {
  log('👀', 'Watching for changes (Ctrl+C to stop)…');
  setInterval(syncOnce, 2000);
  // React instantly to changes made on other devices.
  (async function listen() {
    try {
      const res = await fetch(`${SERVER}/api/events`);
      for await (const _ of res.body) syncOnce();
    } catch { /* server restarting */ }
    setTimeout(listen, 2000);
  })();
}
