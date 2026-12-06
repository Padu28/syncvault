/**
 * Storage layer.
 *
 *  ChunkStore    – content-addressed blob store (sha256 -> bytes). Swappable: the same
 *                  interface maps 1:1 onto Azure Blob Storage (container = "chunks",
 *                  blob name = hash). See README "Running on Azure".
 *  MetadataStore – files, versions, upload sessions. JSON file with atomic writes
 *                  (write temp file + rename) so a crash never leaves half-written state.
 *                  In production this is PostgreSQL (schema in README).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const HASH_RE = /^[a-f0-9]{64}$/;

export class ChunkStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }
  #pathFor(hash) {
    if (!HASH_RE.test(hash)) throw new Error('invalid chunk hash');
    // Fan out into 256 sub-folders (like git objects) so no folder gets huge.
    return path.join(this.dir, hash.slice(0, 2), hash.slice(2));
  }
  has(hash) {
    return fs.existsSync(this.#pathFor(hash));
  }
  async put(hash, bytes) {
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual !== hash) {
      const err = new Error(`chunk integrity check failed (expected ${hash.slice(0, 8)}, got ${actual.slice(0, 8)})`);
      err.status = 422;
      throw err;
    }
    const p = this.#pathFor(hash);
    if (fs.existsSync(p)) return false; // already stored -> dedupe
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, bytes);
    await fsp.rename(tmp, p);
    return true;
  }
  async get(hash) {
    return fsp.readFile(this.#pathFor(hash));
  }
  *list() {
    for (const sub of fs.readdirSync(this.dir)) {
      if (!/^[a-f0-9]{2}$/.test(sub)) continue;
      for (const rest of fs.readdirSync(path.join(this.dir, sub))) {
        const h = sub + rest;
        if (HASH_RE.test(h)) yield h;
      }
    }
  }
  async remove(hash) {
    await fsp.rm(this.#pathFor(hash), { force: true });
  }
}

export class MetadataStore {
  constructor(file) {
    this.file = file;
    this.data = { files: {}, uploads: {}, seq: 0 };
    if (fs.existsSync(file)) {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    this.writing = Promise.resolve();
  }
  /** Serialise writes so two requests can't interleave and corrupt the file. */
  save() {
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(this.data));
      await fsp.rename(tmp, this.file);
    });
    return this.writing;
  }
  nextId(prefix) {
    this.data.seq += 1;
    return `${prefix}_${Date.now().toString(36)}${this.data.seq.toString(36)}`;
  }
}
