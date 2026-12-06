/**
 * Content-Defined Chunking (CDC) using a Gear rolling hash (the core idea behind FastCDC).
 *
 * Why CDC instead of fixed-size blocks?
 *   With fixed 4 KB blocks, inserting ONE byte at the start of a file shifts every block
 *   boundary, so every block hash changes and the whole file is re-uploaded.
 *   With CDC, boundaries are chosen by the *content* (where the rolling hash hits a mask),
 *   so an insert only changes the chunk(s) around the edit. Everything else dedupes.
 *
 * This module is an ES module shared by the browser UI and the Node server/CLI,
 * so both sides always agree on chunk boundaries.
 */

export const DEFAULTS = Object.freeze({
  minSize: 1024,      // 1 KB  – never cut before this
  avgSize: 4096,      // 4 KB  – expected average (mask = avgSize - 1)
  maxSize: 16384,     // 16 KB – always cut at this
});

// Deterministic 256-entry gear table (mulberry32 PRNG, fixed seed) so every client
// computes identical boundaries.
const GEAR = (() => {
  let seed = 0x5eed1234;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) table[i] = next();
  return table;
})();

/**
 * Split bytes into content-defined chunks.
 * @param {Uint8Array} data
 * @param {{minSize?:number, avgSize?:number, maxSize?:number}} [opts]
 * @returns {{offset:number, length:number}[]}
 */
export function chunkBoundaries(data, opts = {}) {
  const { minSize, avgSize, maxSize } = { ...DEFAULTS, ...opts };
  if ((avgSize & (avgSize - 1)) !== 0) throw new Error('avgSize must be a power of two');
  const mask = avgSize - 1;
  const out = [];
  let start = 0;
  const n = data.length;

  while (start < n) {
    const remaining = n - start;
    if (remaining <= minSize) {
      out.push({ offset: start, length: remaining });
      break;
    }
    const end = Math.min(start + maxSize, n);
    let hash = 0;
    let cut = end;
    // Skip the first minSize bytes – no boundary allowed there (speeds things up too).
    for (let i = start + minSize; i < end; i++) {
      hash = ((hash << 1) + GEAR[data[i]]) >>> 0;
      if ((hash & mask) === 0) { cut = i + 1; break; }
    }
    out.push({ offset: start, length: cut - start });
    start = cut;
  }
  return out;
}

/**
 * Chunk + hash. `sha256` is injected so this works in Node (crypto) and browsers (SubtleCrypto).
 * @param {Uint8Array} data
 * @param {(bytes:Uint8Array)=>Promise<string>} sha256 hex digest function
 */
export async function chunkAndHash(data, sha256, opts) {
  const bounds = chunkBoundaries(data, opts);
  const chunks = [];
  for (const b of bounds) {
    const bytes = data.subarray(b.offset, b.offset + b.length);
    chunks.push({ hash: await sha256(bytes), size: b.length, offset: b.offset });
  }
  return chunks;
}
