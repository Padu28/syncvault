import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chunkBoundaries, chunkAndHash } from '../public/chunker.js';
import { diffLines, toHunks, diffStats } from '../src/diff.js';
import { createApp } from '../src/server.js';
import { normalizePath } from '../src/service.js';

const sha256 = async (b) => crypto.createHash('sha256').update(b).digest('hex');
const rand = (n, seed = 1) => { // deterministic pseudo-random bytes
  const out = new Uint8Array(n); let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 24; }
  return out;
};

test('CDC: chunks cover the input exactly and respect min/max sizes', () => {
  const data = rand(300_000);
  const b = chunkBoundaries(data);
  assert.equal(b.reduce((a, c) => a + c.length, 0), data.length);
  b.slice(0, -1).forEach((c) => { assert.ok(c.length >= 1024); assert.ok(c.length <= 16384); });
});

test('CDC: inserting bytes at the start only changes nearby chunks (delta sync works)', async () => {
  const base = rand(200_000, 7);
  const edited = new Uint8Array(base.length + 10);
  edited.set(new TextEncoder().encode('HELLO-WRLD'), 0);
  edited.set(base, 10);
  const a = new Set((await chunkAndHash(base, sha256)).map((c) => c.hash));
  const bChunks = await chunkAndHash(edited, sha256);
  const reused = bChunks.filter((c) => a.has(c.hash)).length;
  assert.ok(reused / bChunks.length > 0.9, `expected >90% chunk reuse, got ${reused}/${bChunks.length}`);
});

test('LCS diff produces a correct minimal edit script', () => {
  const a = ['a', 'b', 'c', 'd', 'e'];
  const b = ['a', 'x', 'c', 'd', 'e', 'f'];
  const ops = diffLines(a, b);
  assert.deepEqual(diffStats(ops), { added: 2, removed: 1 });
  // applying the script reproduces both sides
  assert.deepEqual(ops.filter((o) => o.type !== 'add').map((o) => o.line), a);
  assert.deepEqual(ops.filter((o) => o.type !== 'del').map((o) => o.line), b);
  assert.equal(toHunks(ops, 3).length, 1); // changes are close -> merged
  assert.equal(toHunks(ops, 1).length, 2); // small context -> split
});

test('LCS diff handles empty inputs', () => {
  assert.deepEqual(diffStats(diffLines([], ['x', 'y'])), { added: 2, removed: 0 });
  assert.deepEqual(diffStats(diffLines(['x'], [])), { added: 0, removed: 1 });
  assert.deepEqual(diffLines([], []), []);
});

test('path normalisation blocks traversal', () => {
  assert.equal(normalizePath('\\docs\\a.txt'), 'docs/a.txt');
  assert.throws(() => normalizePath('../etc/passwd'));
  assert.throws(() => normalizePath('a/../../b'));
});

// ---------------- end-to-end over HTTP ----------------
async function withServer(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncvault-'));
  const { server } = createApp({ dataDir });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function upload(base, p, bytes, baseVersion = null, device = 'test', { skipCommit = false, uploadOnly } = {}) {
  const chunks = await chunkAndHash(bytes, sha256);
  const s = await (await fetch(`${base}/api/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: p, baseVersion, device, chunks: chunks.map(({ hash, size }) => ({ hash, size })) }),
  })).json();
  const byHash = new Map(chunks.map((c) => [c.hash, c]));
  const toSend = uploadOnly ? s.missing.slice(0, uploadOnly) : s.missing;
  for (const h of toSend) {
    const c = byHash.get(h);
    const r = await fetch(`${base}/api/uploads/${s.uploadId}/chunks/${h}`, { method: 'PUT', body: bytes.slice(c.offset, c.offset + c.size) });
    assert.equal(r.status, 200);
  }
  if (skipCommit) return { session: s };
  const res = await fetch(`${base}/api/uploads/${s.uploadId}/commit`, { method: 'POST' });
  return { session: s, status: res.status, body: await res.json() };
}

test('e2e: upload, dedupe, versioning, diff, download', async () => {
  await withServer(async (base) => {
    const text = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(i % 50)}`).join('\n');
    const v1 = new TextEncoder().encode(text);
    const r1 = await upload(base, 'docs/big.txt', v1);
    assert.equal(r1.body.file.version, 1);

    const v2 = new TextEncoder().encode(text.replace('line 2000 ', 'line 2000 EDITED '));
    const r2 = await upload(base, 'docs/big.txt', v2, 1);
    assert.equal(r2.body.file.version, 2);
    assert.ok(r2.session.missing.length <= 2, `only the edited chunk(s) should upload, got ${r2.session.missing.length}`);

    const stats = await (await fetch(`${base}/api/stats`)).json();
    assert.ok(stats.dedupeRatio > 1.7, `dedupe ratio ${stats.dedupeRatio}`);

    const diff = await (await fetch(`${base}/api/files/${r2.body.file.id}/diff?from=1&to=2`)).json();
    assert.deepEqual(diff.stats, { added: 1, removed: 1 });

    const dl = Buffer.from(await (await fetch(`${base}/api/files/${r2.body.file.id}/content?v=1`)).arrayBuffer());
    assert.equal(dl.toString(), text);
  });
});

test('e2e: stale baseVersion creates a conflicted copy instead of losing data', async () => {
  await withServer(async (base) => {
    const enc = (s) => new TextEncoder().encode(s);
    const a = await upload(base, 'plan.md', enc('v1'));
    await upload(base, 'plan.md', enc('laptop edit'), 1, 'laptop');      // head -> v2
    const c = await upload(base, 'plan.md', enc('phone edit'), 1, 'phone'); // still based on v1
    assert.ok(c.body.conflict);
    assert.match(c.body.conflict.copyPath, /^plan \(conflict phone .+\)\.md$/);
    const files = await (await fetch(`${base}/api/files`)).json();
    assert.equal(files.length, 2);
    assert.equal(files.find((f) => f.id === a.body.file.id).version, 2);
  });
});

test('e2e: interrupted upload resumes and commit refuses missing chunks', async () => {
  await withServer(async (base) => {
    const bytes = rand(120_000, 3);
    const first = await upload(base, 'video.bin', bytes, null, 't', { skipCommit: true, uploadOnly: 3 });
    const early = await fetch(`${base}/api/uploads/${first.session.uploadId}/commit`, { method: 'POST' });
    assert.equal(early.status, 409);
    const status = await (await fetch(`${base}/api/uploads/${first.session.uploadId}`)).json();
    assert.equal(status.missing.length, first.session.missing.length - 3);
  });
});

test('e2e: corrupted chunk is rejected by hash check', async () => {
  await withServer(async (base) => {
    const bytes = rand(5000, 9);
    const { session } = await upload(base, 'x.bin', bytes, null, 't', { skipCommit: true, uploadOnly: 0 });
    const h = session.missing[0];
    const r = await fetch(`${base}/api/uploads/${session.uploadId}/chunks/${h}`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) });
    assert.equal(r.status, 422);
  });
});

test('e2e: restore, recycle bin and purge with garbage collection', async () => {
  await withServer(async (base) => {
    const enc = (s) => new TextEncoder().encode(s);
    const { body } = await upload(base, 'a.txt', enc('one'));
    await upload(base, 'a.txt', enc('two'), 1);
    const restored = await (await fetch(`${base}/api/files/${body.file.id}/restore`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1 }),
    })).json();
    assert.equal(restored.version, 3);
    const content = await (await fetch(`${base}/api/files/${body.file.id}/content`)).text();
    assert.equal(content, 'one');

    await fetch(`${base}/api/files/${body.file.id}`, { method: 'DELETE' });
    assert.equal((await (await fetch(`${base}/api/files`)).json()).length, 0);
    const purge = await (await fetch(`${base}/api/files/${body.file.id}/purge`, { method: 'DELETE' })).json();
    assert.equal(purge.chunksRemoved, 2);
  });
});
