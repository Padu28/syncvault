# ☁️ SyncVault: OneDrive-style file sync with delta uploads

![ci](https://github.com/Padu28/syncvault/actions/workflows/ci.yml/badge.svg)

SyncVault is a cloud file-sync system: a web app, a two-way desktop sync client and an HTTP API.
When you edit one line of a 50 MB file, only the changed ~4 KB chunk is uploaded. Every version is kept,
you can compare any two versions with an LCS diff, and edits made at the same time on two devices never overwrite each other.

> **Zero dependencies.** You only need Node.js 18 or newer. There is no `npm install`.

![screenshot](docs/screenshot.png)

| File list with live dedupe stats | LCS diff between two versions |
|---|---|
| ![File list with live dedupe stats](docs/files.png) | ![LCS diff between two versions](docs/version-diff.png) |

## ✨ Features

| Feature | How it works |
|---|---|
| **Delta sync** | Files are split with **content-defined chunking** (Gear rolling hash, FastCDC-style). Only chunks the server does not already have are uploaded. |
| **Global deduplication** | Chunks are content-addressed (SHA-256), so identical data is stored once across all files and versions. The UI shows the dedupe ratio live. |
| **Resumable uploads** | An upload is a server-side session. After a network drop, the client asks what is still missing and continues from there. Each chunk is retried with exponential backoff. |
| **Integrity** | Every chunk is re-hashed on arrival. A corrupted chunk is rejected with `422`. |
| **Version history** | Up to 25 versions per file (configurable). You can restore any version, which creates a new version so nothing is lost. |
| **Version diff (DP)** | A line-level **Longest Common Subsequence** dynamic program, with prefix/suffix trimming and a memory cap. |
| **Conflict handling** | Optimistic concurrency. A client sends `baseVersion`. If the file changed since then, the edit is saved as a *conflicted copy* (the same model OneDrive and Dropbox use). |
| **Live sync** | Server-Sent Events push every change to all open browsers and sync clients instantly. |
| **Recycle bin + GC** | Delete moves a file to the bin. "Delete forever" runs **mark-and-sweep garbage collection** over unreferenced chunks. |
| **Desktop client** | `client/sync-client.js` does two-way sync of a local folder, with atomic file writes and a watch mode. |

## 🚀 Run it

```bash
git clone https://github.com/Padu28/syncvault.git
cd syncvault
npm start                 # http://localhost:4000
npm run demo              # (2nd terminal) seed sample files, versions and a conflict
npm test                  # 10 tests: unit + end-to-end over HTTP
```

Two-way sync of a local folder (try it with two folders to simulate two devices):

```bash
node client/sync-client.js ./my-laptop --device laptop --watch
node client/sync-client.js ./my-phone  --device phone  --watch
```

**To see a conflict:** open the same text file in two browser tabs, save in tab A, then save in tab B.

## 🏗 Architecture

```mermaid
flowchart LR
  subgraph Client["Browser / Desktop client"]
    A[File] --> B[CDC chunker<br/>Gear rolling hash]
    B --> C[SHA-256 per chunk]
  end
  C -- "1. manifest [hash,size]" --> API
  API -- "2. missing chunks only" --> C
  C -- "3. PUT missing chunks (4 parallel, retry)" --> API
  C -- "4. commit(baseVersion)" --> API
  subgraph Server
    API[HTTP API] --> S[SyncService<br/>versions · conflicts · GC]
    S --> M[(Metadata<br/>JSON → PostgreSQL)]
    S --> CH[(Chunk store<br/>disk → Azure Blob)]
    S -- change events --> SSE[SSE broadcaster]
  end
  SSE -- live updates --> Client
```

### Upload protocol

1. `POST /api/uploads {path, chunks:[{hash,size}], baseVersion}` → `{uploadId, missing:[...]}`
2. `PUT /api/uploads/:id/chunks/:hash` for each missing chunk (raw bytes; the server verifies the hash)
3. `POST /api/uploads/:id/commit`. This fails with `409` if any chunk is still missing. Otherwise it creates a new version or a conflicted copy.

### Why content-defined chunking?
With fixed 4 KB blocks, inserting one byte at the start shifts every block boundary, so the whole file would be re-uploaded.
CDC cuts where `rollingHash & mask == 0`, so boundaries move *with the content*. In the test suite, inserting 10 bytes at the
start of a 200 KB file still reuses more than 90% of its chunks. Min, average and max chunk sizes (1 / 4 / 16 KB) keep chunks from getting too small or too large.

### The DP: LCS line diff
```
dp[i][j] = a[i] == b[j] ? 1 + dp[i+1][j+1] : max(dp[i+1][j], dp[i][j+1])
```
* Trim the common prefix and suffix first. Real edits are local, so an n×m table usually shrinks to a few lines.
* The table is a flat `Uint32Array` (cache friendly), and reconstruction walks it forward.
* Beyond 25M cells it falls back to a coarse replace diff instead of using up memory. (Myers' O(ND) algorithm is the next step.)
* Complexity: O(n·m) time and space on the trimmed middle section.

## 🌐 Running on Azure (production design)

| Local | Azure |
|---|---|
| `ChunkStore` (disk, git-style fan-out) | **Azure Blob Storage**: container `chunks`, blob name = hash, immutable, cool tier for old chunks |
| `MetadataStore` (JSON, atomic rename) | **Azure Database for PostgreSQL** (schema below) |
| SSE from one node | **Azure Web PubSub** or Redis pub/sub fan-out across nodes |
| GC on purge | Nightly mark-and-sweep job (**Azure Functions** timer) |
| Upload sessions | TTL rows, expired hourly |

```sql
CREATE TABLE files    (id text PRIMARY KEY, path text UNIQUE, deleted_at timestamptz, conflict_of text);
CREATE TABLE versions (file_id text, v int, size bigint, hash char(64), device text, created_at timestamptz,
                       PRIMARY KEY (file_id, v));
CREATE TABLE version_chunks (file_id text, v int, idx int, chunk char(64), PRIMARY KEY (file_id, v, idx));
-- commit = one transaction: SELECT head FOR UPDATE; compare baseVersion; INSERT version.
```

**Scaling:** the API is stateless, so it scales out behind a load balancer. Metadata is sharded by user ID. Chunk storage is effectively unlimited.
Hot downloads can go through Azure Front Door CDN, since chunks are immutable and cache forever.

## 🧪 Tests
`npm test` runs 10 tests: chunk coverage and size bounds, insert-locality (delta sync), LCS correctness, path traversal,
and end-to-end over real HTTP (dedupe ratio, diff, conflict copy, resumable upload, corrupt-chunk rejection, restore, GC).

## 📄 Resume bullets
- Built a OneDrive-style file sync service in Node.js with **content-defined chunking** and **SHA-256 dedup**. Editing one line of a 33 KB file uploads 1 of 8 chunks; the sample dataset reaches a **3× storage dedupe ratio**.
- Designed a **resumable, integrity-checked upload protocol** and **optimistic-concurrency conflict resolution** (conflicted copies), with live multi-device updates over Server-Sent Events.
- Implemented an **LCS dynamic-programming diff** with prefix/suffix trimming, plus mark-and-sweep chunk garbage collection. Covered by 10 unit and end-to-end tests.

## 🗂 Structure
```
src/server.js      HTTP API + static UI (node:http)
src/service.js     sync engine: upload sessions, versions, conflicts, restore, GC
src/store.js       chunk store (content-addressed) + metadata store (atomic writes)
src/diff.js        LCS DP diff + hunks
public/chunker.js  CDC chunker shared by browser and Node
public/            web UI (vanilla JS, no build step)
client/            two-way desktop sync client
scripts/demo.js    seeds sample data
test/              node:test suite
```
