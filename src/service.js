/**
 * SyncService – the sync engine. Pure business logic, no HTTP.
 *
 * Upload protocol (delta sync + resumable):
 *   1. Client chunks the file locally (CDC) and sends the manifest: [{hash,size}, ...]
 *   2. Server answers with the chunks it does NOT have  -> only those get uploaded.
 *      (Editing 1 line in a 50 MB file uploads ~1 chunk, not 50 MB.)
 *   3. Client PUTs each missing chunk. Each is verified by sha256 on arrival.
 *   4. If the connection drops, the client asks for the session again and the server
 *      recomputes `missing` – it resumes exactly where it stopped.
 *   5. Commit: server checks every chunk exists, then creates a new version atomically.
 *
 * Conflict handling (optimistic concurrency, same model as OneDrive/Dropbox):
 *   The client sends `baseVersion` = the version it last synced. If the server head moved
 *   on in the meantime, both edits are kept: the incoming one becomes a "conflicted copy".
 */
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import path from 'node:path';
import { diffLines, toHunks, diffStats } from './diff.js';

const HASH_RE = /^[a-f0-9]{64}$/;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export class SyncError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function normalizePath(p) {
  if (typeof p !== 'string') throw new SyncError(400, 'path is required');
  const parts = p.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  if (parts.length === 0) throw new SyncError(400, 'path is empty');
  if (parts.some((s) => s === '..')) throw new SyncError(400, 'path traversal is not allowed');
  const out = parts.join('/');
  if (out.length > 512) throw new SyncError(400, 'path too long');
  if (/[\u0000-\u001f<>:"|?*]/.test(out)) throw new SyncError(400, 'path has invalid characters');
  return out;
}

export class SyncService extends EventEmitter {
  constructor({ chunks, meta, maxVersions = 25, maxChunkSize = 64 * 1024 }) {
    super();
    this.chunks = chunks;
    this.meta = meta;
    this.maxVersions = maxVersions;
    this.maxChunkSize = maxChunkSize;
  }

  get #files() { return this.meta.data.files; }
  get #uploads() { return this.meta.data.uploads; }

  // ---------- queries ----------

  listFiles({ includeDeleted = false } = {}) {
    return Object.values(this.#files)
      .filter((f) => includeDeleted || !f.deletedAt)
      .map((f) => this.#summary(f))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getFile(id) {
    const f = this.#files[id];
    if (!f) throw new SyncError(404, 'file not found');
    return {
      ...this.#summary(f),
      versions: [...f.versions].reverse().map((v) => ({
        v: v.v, size: v.size, hash: v.hash, device: v.device, createdAt: v.createdAt,
        chunkCount: v.chunks.length, newChunks: v.newChunks ?? v.chunks.length,
        restoredFrom: v.restoredFrom,
      })),
    };
  }

  #summary(f) {
    const head = f.versions[f.versions.length - 1];
    return {
      id: f.id, path: f.path, name: path.posix.basename(f.path),
      size: head.size, version: head.v, versionCount: f.versions.length,
      updatedAt: head.createdAt, device: head.device, hash: head.hash,
      deletedAt: f.deletedAt || null, conflictOf: f.conflictOf || null,
    };
  }

  #findByPath(p) {
    return Object.values(this.#files).find((f) => f.path === p);
  }

  #version(f, v) {
    const ver = v == null ? f.versions[f.versions.length - 1] : f.versions.find((x) => x.v === Number(v));
    if (!ver) throw new SyncError(404, `version ${v} not found`);
    return ver;
  }

  /** Returns an async iterator of the bytes of a version, chunk by chunk (streaming). */
  async *readVersion(id, v) {
    const f = this.#files[id];
    if (!f) throw new SyncError(404, 'file not found');
    for (const h of this.#version(f, v).chunks) yield await this.chunks.get(h);
  }

  async readVersionBuffer(id, v) {
    const parts = [];
    for await (const c of this.readVersion(id, v)) parts.push(c);
    return Buffer.concat(parts);
  }

  async diff(id, from, to) {
    const f = this.#files[id];
    if (!f) throw new SyncError(404, 'file not found');
    const a = await this.readVersionBuffer(id, from);
    const b = await this.readVersionBuffer(id, to);
    if (isBinary(a) || isBinary(b)) return { binary: true };
    const ops = diffLines(splitLines(a.toString('utf8')), splitLines(b.toString('utf8')));
    return { binary: false, stats: diffStats(ops), hunks: toHunks(ops, 3) };
  }

  stats() {
    let logical = 0;
    let versions = 0;
    const referenced = new Map(); // hash -> size
    for (const f of Object.values(this.#files)) {
      for (const v of f.versions) {
        logical += v.size;
        versions++;
        v.chunks.forEach((h, i) => referenced.set(h, v.chunkSizes?.[i] ?? 0));
      }
    }
    let physical = 0;
    for (const s of referenced.values()) physical += s;
    return {
      files: this.listFiles().length,
      versions,
      chunks: referenced.size,
      logicalBytes: logical,
      physicalBytes: physical,
      savedBytes: Math.max(0, logical - physical),
      dedupeRatio: physical ? +(logical / physical).toFixed(2) : 1,
    };
  }

  // ---------- upload protocol ----------

  createUpload({ path: rawPath, chunks, baseVersion = null, device = 'web' }) {
    const p = normalizePath(rawPath);
    if (!Array.isArray(chunks)) throw new SyncError(400, 'chunks[] is required');
    let size = 0;
    for (const c of chunks) {
      if (!c || !HASH_RE.test(c.hash)) throw new SyncError(400, 'invalid chunk hash in manifest');
      if (!Number.isInteger(c.size) || c.size < 0 || c.size > this.maxChunkSize) {
        throw new SyncError(400, 'invalid chunk size in manifest');
      }
      size += c.size;
    }
    const id = this.meta.nextId('up');
    const upload = {
      id, path: p, size, baseVersion, device: String(device).slice(0, 64),
      chunks: chunks.map((c) => ({ hash: c.hash, size: c.size })),
      createdAt: Date.now(),
    };
    this.#uploads[id] = upload;
    const status = this.uploadStatus(id);
    upload.newChunks = status.missing.length; // remembered for "x uploaded / y reused" in history
    this.meta.save();
    return status;
  }

  uploadStatus(id) {
    const u = this.#uploads[id];
    if (!u) throw new SyncError(404, 'upload session not found or expired');
    const missing = [...new Set(u.chunks.filter((c) => !this.chunks.has(c.hash)).map((c) => c.hash))];
    const unique = new Set(u.chunks.map((c) => c.hash)).size;
    return {
      uploadId: u.id, path: u.path, size: u.size,
      totalChunks: u.chunks.length, uniqueChunks: unique,
      missing, reused: unique - missing.length,
    };
  }

  async putChunk(uploadId, hash, bytes) {
    const u = this.#uploads[uploadId];
    if (!u) throw new SyncError(404, 'upload session not found or expired');
    if (!u.chunks.some((c) => c.hash === hash)) throw new SyncError(400, 'chunk is not part of this upload');
    if (bytes.length > this.maxChunkSize) throw new SyncError(413, 'chunk too large');
    const stored = await this.chunks.put(hash, bytes);
    return { hash, stored };
  }

  async commit(uploadId) {
    const u = this.#uploads[uploadId];
    if (!u) throw new SyncError(404, 'upload session not found or expired');
    const status = this.uploadStatus(uploadId);
    if (status.missing.length) {
      throw new SyncError(409, `cannot commit: ${status.missing.length} chunk(s) still missing`);
    }
    const hashes = u.chunks.map((c) => c.hash);
    const fileHash = crypto.createHash('sha256').update(hashes.join('')).digest('hex');
    const existing = this.#findByPath(u.path);
    delete this.#uploads[uploadId];

    const newVersion = (v) => ({
      v, size: u.size, hash: fileHash, chunks: hashes, chunkSizes: u.chunks.map((c) => c.size),
      device: u.device, createdAt: Date.now(), newChunks: u.newChunks ?? 0,
    });

    let result;
    if (!existing) {
      result = { file: this.#createFile(u.path, newVersion(1)), conflict: null, unchanged: false };
    } else {
      const head = existing.versions[existing.versions.length - 1];
      if (head.hash === fileHash && !existing.deletedAt) {
        result = { file: this.#summary(existing), conflict: null, unchanged: true };
      } else if (existing.deletedAt || u.baseVersion === head.v) {
        // Fast-forward: client edited the latest version (or file was in recycle bin).
        existing.deletedAt = null;
        existing.versions.push(newVersion(head.v + 1));
        this.#trimVersions(existing);
        result = { file: this.#summary(existing), conflict: null, unchanged: false };
      } else {
        // Someone else changed the file since this client last synced -> keep both.
        const copyPath = conflictPath(u.path, u.device);
        const copy = this.#createFile(copyPath, newVersion(1));
        this.#files[copy.id].conflictOf = existing.id;
        result = {
          file: this.#summary(this.#files[copy.id]),
          conflict: { originalId: existing.id, originalVersion: head.v, yourBase: u.baseVersion, copyPath },
          unchanged: false,
        };
      }
    }
    await this.meta.save();
    if (!result.unchanged) this.emit('change', { type: 'commit', file: result.file, conflict: result.conflict });
    return result;
  }

  #createFile(p, version) {
    const id = this.meta.nextId('f');
    this.#files[id] = { id, path: p, versions: [version], deletedAt: null };
    return this.#summary(this.#files[id]);
  }

  #trimVersions(f) {
    if (f.versions.length > this.maxVersions) f.versions.splice(0, f.versions.length - this.maxVersions);
  }

  // ---------- mutations ----------

  async restore(id, v) {
    const f = this.#files[id];
    if (!f) throw new SyncError(404, 'file not found');
    const src = this.#version(f, v);
    const head = f.versions[f.versions.length - 1];
    f.versions.push({ ...src, v: head.v + 1, createdAt: Date.now(), restoredFrom: src.v, newChunks: 0 });
    f.deletedAt = null;
    this.#trimVersions(f);
    await this.meta.save();
    const file = this.#summary(f);
    this.emit('change', { type: 'restore', file });
    return file;
  }

  async remove(id) {
    const f = this.#files[id];
    if (!f) throw new SyncError(404, 'file not found');
    f.deletedAt = Date.now();
    await this.meta.save();
    this.emit('change', { type: 'delete', file: this.#summary(f) });
    return { ok: true };
  }

  async purge(id) {
    if (!this.#files[id]) throw new SyncError(404, 'file not found');
    delete this.#files[id];
    await this.meta.save();
    const removed = await this.gc();
    this.emit('change', { type: 'purge', id });
    return { ok: true, chunksRemoved: removed };
  }

  /** Mark-and-sweep garbage collection of chunks no version references any more. */
  async gc() {
    const live = new Set();
    for (const f of Object.values(this.#files)) for (const v of f.versions) v.chunks.forEach((h) => live.add(h));
    for (const u of Object.values(this.#uploads)) u.chunks.forEach((c) => live.add(c.hash));
    let removed = 0;
    for (const h of this.#allStoredHashes()) {
      if (!live.has(h)) { await this.chunks.remove(h); removed++; }
    }
    return removed;
  }

  *#allStoredHashes() {
    // Only the disk store supports listing; other stores can skip GC.
    if (typeof this.chunks.list === 'function') yield* this.chunks.list();
  }

  expireUploads(now = Date.now()) {
    let n = 0;
    for (const [id, u] of Object.entries(this.#uploads)) {
      if (now - u.createdAt > UPLOAD_TTL_MS) { delete this.#uploads[id]; n++; }
    }
    if (n) this.meta.save();
    return n;
  }
}

export function conflictPath(p, device) {
  const dir = path.posix.dirname(p);
  const ext = path.posix.extname(p);
  const base = path.posix.basename(p, ext);
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const safeDevice = String(device).replace(/[^\w-]/g, '').slice(0, 24) || 'device';
  const name = `${base} (conflict ${safeDevice} ${stamp})${ext}`;
  return dir === '.' ? name : `${dir}/${name}`;
}

function splitLines(s) {
  const lines = s.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
