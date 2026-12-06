/**
 * SyncVault HTTP API + static web UI. Zero dependencies (node:http only).
 *
 *   GET    /api/files                         list files (?deleted=1 for recycle bin)
 *   GET    /api/files/:id                     file + version history
 *   GET    /api/files/:id/content?v=N         download (streams chunk by chunk)
 *   GET    /api/files/:id/diff?from=A&to=B    LCS line diff between two versions
 *   POST   /api/files/:id/restore {version}   restore an old version (creates a new one)
 *   DELETE /api/files/:id                     move to recycle bin
 *   DELETE /api/files/:id/purge               delete forever + garbage-collect chunks
 *   POST   /api/uploads                       start upload, returns chunks the server is missing
 *   GET    /api/uploads/:id                   resume: what is still missing?
 *   PUT    /api/uploads/:id/chunks/:hash      upload one chunk (raw bytes, sha256 verified)
 *   POST   /api/uploads/:id/commit            create the new version / conflicted copy
 *   GET    /api/stats                         dedupe + storage stats
 *   GET    /api/events                        Server-Sent Events: live changes for all clients
 *   GET    /healthz                           liveness probe
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChunkStore, MetadataStore } from './store.js';
import { SyncService, SyncError } from './service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.json': 'application/json',
};

export function createApp({ dataDir = path.join(ROOT, 'data'), maxVersions } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const service = new SyncService({
    chunks: new ChunkStore(path.join(dataDir, 'chunks')),
    meta: new MetadataStore(path.join(dataDir, 'meta.json')),
    maxVersions,
  });
  const sseClients = new Set();
  service.on('change', (evt) => {
    const msg = `event: change\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) res.write(msg);
  });

  const routes = [
    ['GET', /^\/api\/files$/, (req, res, m, url) =>
      json(res, 200, service.listFiles({ includeDeleted: url.searchParams.get('deleted') === '1' }))],
    ['GET', /^\/api\/files\/([\w-]+)$/, (req, res, m) => json(res, 200, service.getFile(m[1]))],
    ['GET', /^\/api\/files\/([\w-]+)\/content$/, async (req, res, m, url) => {
      const file = service.getFile(m[1]);
      const v = url.searchParams.get('v');
      const ver = v ? file.versions.find((x) => x.v === Number(v)) : file.versions[0];
      if (!ver) throw new SyncError(404, 'version not found');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': ver.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      });
      for await (const chunk of service.readVersion(m[1], v)) {
        if (!res.write(chunk)) await new Promise((r) => res.once('drain', r)); // backpressure
      }
      res.end();
    }],
    ['GET', /^\/api\/files\/([\w-]+)\/diff$/, async (req, res, m, url) =>
      json(res, 200, await service.diff(m[1], url.searchParams.get('from'), url.searchParams.get('to')))],
    ['POST', /^\/api\/files\/([\w-]+)\/restore$/, async (req, res, m) => {
      const body = await readJson(req);
      json(res, 200, await service.restore(m[1], body.version));
    }],
    ['DELETE', /^\/api\/files\/([\w-]+)$/, async (req, res, m) => json(res, 200, await service.remove(m[1]))],
    ['DELETE', /^\/api\/files\/([\w-]+)\/purge$/, async (req, res, m) => json(res, 200, await service.purge(m[1]))],
    ['POST', /^\/api\/uploads$/, async (req, res) => json(res, 201, service.createUpload(await readJson(req)))],
    ['GET', /^\/api\/uploads\/([\w-]+)$/, (req, res, m) => json(res, 200, service.uploadStatus(m[1]))],
    ['PUT', /^\/api\/uploads\/([\w-]+)\/chunks\/([a-f0-9]{64})$/, async (req, res, m) => {
      const bytes = await readBody(req, service.maxChunkSize);
      json(res, 200, await service.putChunk(m[1], m[2], bytes));
    }],
    ['POST', /^\/api\/uploads\/([\w-]+)\/commit$/, async (req, res, m) => json(res, 200, await service.commit(m[1]))],
    ['GET', /^\/api\/stats$/, (req, res) => json(res, 200, service.stats())],
    ['GET', /^\/api\/events$/, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    }],
    ['GET', /^\/healthz$/, (req, res) => json(res, 200, { ok: true })],
  ];

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const url = new URL(req.url, 'http://localhost');
      for (const [method, re, handler] of routes) {
        const m = url.pathname.match(re);
        if (m && req.method === method) {
          await handler(req, res, m, url);
          return;
        }
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res);
      throw new SyncError(404, 'not found');
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(err);
      if (!res.headersSent) json(res, status, { error: err.message });
      else res.end();
    } finally {
      if (process.env.LOG) console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });

  const gcTimer = setInterval(() => service.expireUploads(), 60 * 60 * 1000);
  gcTimer.unref();
  server.on('close', () => { for (const r of sseClients) r.end(); });
  return { server, service };
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new SyncError(413, 'payload too large')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 5 * 1024 * 1024);
  try { return buf.length ? JSON.parse(buf.toString('utf8')) : {}; }
  catch { throw new SyncError(400, 'invalid JSON body'); }
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

// Run directly: `node src/server.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4000;
  const { server } = createApp({ dataDir: process.env.DATA_DIR });
  server.listen(port, () => console.log(`SyncVault running at http://localhost:${port}`));
}
