/**
 * Seeds a running SyncVault server with sample files, edits and a conflict,
 * so the UI shows versions, dedupe savings and the conflict flow right away.
 *
 *   npm start          (terminal 1)
 *   npm run demo       (terminal 2)
 */
import crypto from 'node:crypto';
import { chunkAndHash } from '../public/chunker.js';

const SERVER = process.env.SERVER || 'http://localhost:4000';
const sha256 = async (b) => crypto.createHash('sha256').update(b).digest('hex');
const enc = (s) => new TextEncoder().encode(s);

async function upload(path, bytes, baseVersion, device) {
  const chunks = await chunkAndHash(bytes, sha256);
  const post = (url, body) => fetch(SERVER + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  }).then((r) => r.json());
  const s = await post('/api/uploads', { path, baseVersion, device, chunks: chunks.map(({ hash, size }) => ({ hash, size })) });
  for (const h of s.missing) {
    const c = chunks.find((x) => x.hash === h);
    await fetch(`${SERVER}/api/uploads/${s.uploadId}/chunks/${h}`, { method: 'PUT', body: bytes.slice(c.offset, c.offset + c.size) });
  }
  const r = await post(`/api/uploads/${s.uploadId}/commit`);
  console.log(`${r.conflict ? '⚠ conflict ' : '✓'} ${path} v${r.file.version}  (${s.missing.length}/${s.totalChunks} chunks uploaded)`);
  return r;
}

const report = Array.from({ length: 600 }, (_, i) =>
  `Q${(i % 4) + 1} metric ${i}: revenue=${(i * 37) % 1000}k  region=${['APAC', 'EMEA', 'NA'][i % 3]}  status=on-track`).join('\n');

const code = `export function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
  return dp[a.length][b.length];
}
`;

const plan = `# Launch plan

- [x] Finalise design review
- [ ] Load test sync service (target: 2k uploads/s)
- [ ] Write runbook
`;

let r = await upload('reports/quarterly-metrics.txt', enc(report), null, 'surface-laptop');
r = await upload('reports/quarterly-metrics.txt', enc(report.replace('metric 300: revenue=100k', 'metric 300: revenue=140k (revised)')), 1, 'surface-laptop');
await upload('reports/quarterly-metrics.txt', enc(report.replace('metric 300: revenue=100k', 'metric 300: revenue=140k (revised)') + '\nSigned off by finance'), 2, 'desktop-pc');
await upload('reports/quarterly-metrics-copy.txt', enc(report), null, 'desktop-pc'); // pure duplicate -> 0 chunks uploaded

let c = await upload('src/editDistance.js', enc(code), null, 'surface-laptop');
await upload('src/editDistance.js', enc(code.replace('export function', '/** Levenshtein distance, O(n*m) DP */\nexport function')), 1, 'desktop-pc');

await upload('launch-plan.md', enc(plan), null, 'surface-laptop');
await upload('launch-plan.md', enc(plan.replace('- [ ] Write runbook', '- [x] Write runbook')), 1, 'surface-laptop');
await upload('launch-plan.md', enc(plan + '- [ ] Book demo room\n'), 1, 'pixel-phone'); // stale base -> conflict

await upload('data/users.csv', enc('id,name,team\n1,Asha,Storage\n2,Ravi,Sync\n3,Meera,Identity\n'), null, 'desktop-pc');
console.log('\nDone. Open http://localhost:4000');
