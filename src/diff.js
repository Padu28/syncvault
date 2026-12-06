/**
 * Line-level diff using the Longest Common Subsequence (LCS) dynamic program.
 *
 *   dp[i][j] = length of LCS of a[i..] and b[j..]
 *   dp[i][j] = a[i] === b[j] ? 1 + dp[i+1][j+1]
 *                            : max(dp[i+1][j], dp[i][j+1])
 *
 * Optimisations used in practice (and asked about in interviews):
 *   1. Trim the common prefix and suffix first – most edits are local, so the
 *      DP table usually becomes tiny.
 *   2. Store the table as one flat Uint32Array (cache friendly, no nested arrays).
 *   3. Hard cap on table size; beyond it we fall back to a coarse "replace" diff
 *      instead of allocating gigabytes.
 *
 * Time O(n*m), space O(n*m) on the trimmed middle section.
 */

const MAX_CELLS = 25_000_000; // ~100 MB of Uint32 – safety cap

/**
 * @param {string[]} a old lines
 * @param {string[]} b new lines
 * @returns {{type:'same'|'add'|'del', line:string, oldNo?:number, newNo?:number}[]}
 */
export function diffLines(a, b) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre && suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) suf++;

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const ops = [];

  for (let i = 0; i < pre; i++) ops.push({ type: 'same', line: a[i] });
  ops.push(...lcsOps(midA, midB));
  for (let i = a.length - suf; i < a.length; i++) ops.push({ type: 'same', line: a[i] });

  // Attach line numbers for the UI.
  let o = 1, nn = 1;
  for (const op of ops) {
    if (op.type === 'same') { op.oldNo = o++; op.newNo = nn++; }
    else if (op.type === 'del') op.oldNo = o++;
    else op.newNo = nn++;
  }
  return ops;
}

function lcsOps(a, b) {
  const n = a.length, m = b.length;
  if (n === 0) return b.map((line) => ({ type: 'add', line }));
  if (m === 0) return a.map((line) => ({ type: 'del', line }));
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    return [...a.map((line) => ({ type: 'del', line })), ...b.map((line) => ({ type: 'add', line }))];
  }

  const W = m + 1;
  const dp = new Uint32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] = a[i] === b[j]
        ? dp[(i + 1) * W + j + 1] + 1
        : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    }
  }

  // Walk the table forward to reconstruct the edit script.
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ type: 'same', line: a[i] }); i++; j++; }
    else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push({ type: 'del', line: a[i] }); i++; }
    else { ops.push({ type: 'add', line: b[j] }); j++; }
  }
  while (i < n) ops.push({ type: 'del', line: a[i++] });
  while (j < m) ops.push({ type: 'add', line: b[j++] });
  return ops;
}

/** Group a flat op list into hunks with `context` unchanged lines around each change. */
export function toHunks(ops, context = 3) {
  const hunks = [];
  let cur = null;
  let lastChange = -Infinity;
  ops.forEach((op, idx) => {
    if (op.type !== 'same') {
      if (!cur || idx - lastChange > context * 2) {
        cur = { ops: [] };
        hunks.push(cur);
        for (let k = Math.max(0, idx - context); k < idx; k++) cur.ops.push(ops[k]);
      } else {
        for (let k = lastChange + 1; k < idx; k++) cur.ops.push(ops[k]);
      }
      cur.ops.push(op);
      lastChange = idx;
    }
  });
  // trailing context
  for (const h of hunks) {
    const lastIdx = ops.indexOf(h.ops[h.ops.length - 1]);
    for (let k = lastIdx + 1; k < Math.min(ops.length, lastIdx + 1 + context); k++) {
      if (ops[k].type !== 'same') break;
      h.ops.push(ops[k]);
    }
  }
  return hunks;
}

export function diffStats(ops) {
  let added = 0, removed = 0;
  for (const op of ops) { if (op.type === 'add') added++; else if (op.type === 'del') removed++; }
  return { added, removed };
}
