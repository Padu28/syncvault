import { chunkAndHash } from './chunker.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEVICE = sessionStorage.getItem('device') || (() => {
  const d = `browser-${Math.random().toString(36).slice(2, 6)}`;
  sessionStorage.setItem('device', d);
  return d;
})();

const state = { files: [], all: [], view: 'files', selected: null, detail: null, picked: [], editing: null };

// ---------------- helpers ----------------
function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}
function fmtTime(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 45) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
function fileType(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map = {
    doc: ['txt', 'md', 'doc', 'docx', 'rtf', 'odt'],
    code: ['js', 'ts', 'py', 'java', 'go', 'c', 'cpp', 'cs', 'html', 'css', 'json', 'yml', 'yaml', 'sh', 'rs', 'kt'],
    img: ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp'],
    data: ['csv', 'xlsx', 'xls', 'sql', 'db', 'parquet'],
    pdf: ['pdf'], zip: ['zip', 'tar', 'gz', 'rar', '7z'],
  };
  const kind = Object.keys(map).find((k) => map[k].includes(ext)) || 'other';
  return { kind, label: (ext || 'file').slice(0, 4).toUpperCase() };
}
const iconHtml = (name, big = false) => {
  const t = fileType(name);
  return `<div class="file-icon ${big ? 'big' : ''} ft-${t.kind}">${esc(t.label)}</div>`;
};
const isTextName = (n) => ['doc', 'code', 'data'].includes(fileType(n).kind) || !n.includes('.');

async function api(method, url, body, raw = false) {
  const res = await fetch(url, {
    method,
    headers: body && !raw ? { 'Content-Type': 'application/json' } : undefined,
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

const sha256 = async (bytes) => {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

// ---------------- toasts ----------------
function toast(html, kind = '', ms = 4500) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = html;
  $('#toasts').append(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

// ---------------- data ----------------
async function load() {
  const [all, stats] = await Promise.all([api('GET', '/api/files?deleted=1'), api('GET', '/api/stats')]);
  state.all = all;
  renderCounts();
  renderStats(stats);
  renderTable();
  if (state.selected) {
    if (all.some((f) => f.id === state.selected)) await openDetails(state.selected, true);
    else closeDetails();
  }
}

function renderCounts() {
  const live = state.all.filter((f) => !f.deletedAt);
  $('#countFiles').textContent = live.length;
  const c = live.filter((f) => f.conflictOf).length;
  $('#countConflicts').textContent = c;
  $('#countConflicts').toggleAttribute('data-zero', c === 0);
  $('#countBin').textContent = state.all.filter((f) => f.deletedAt).length;
}

function renderStats(s) {
  const pct = s.logicalBytes ? Math.round((s.savedBytes / s.logicalBytes) * 100) : 0;
  $('#savedPct').textContent = `${pct}%`;
  $('#ratio').textContent = `${s.dedupeRatio.toFixed(1)}×`;
  $('#logical').textContent = fmtBytes(s.logicalBytes);
  $('#physical').textContent = fmtBytes(s.physicalBytes);
  $('#chunks').textContent = s.chunks.toLocaleString();
  $('#versions').textContent = s.versions.toLocaleString();
  $('#ringFg').style.strokeDashoffset = String(314.16 * (1 - pct / 100));
}

const VIEWS = {
  files: { title: 'My files', sub: 'Everything here syncs across your devices automatically.', filter: (f) => !f.deletedAt,
    empty: ['No files yet', 'Drag files here, or create a text file to try versioning and diffs.'] },
  conflicts: { title: 'Conflicts', sub: 'When two devices edit the same file, both edits are kept. Review and merge them here.',
    filter: (f) => !f.deletedAt && f.conflictOf, empty: ['No conflicts', 'Edit one file in two browser tabs and save both to see one appear.'] },
  bin: { title: 'Recycle bin', sub: 'Deleted files keep their full version history until you delete them forever.',
    filter: (f) => f.deletedAt, empty: ['Recycle bin is empty', 'Files you delete show up here.'] },
};

function renderTable() {
  const v = VIEWS[state.view];
  const q = $('#search').value.trim().toLowerCase();
  const rows = state.all.filter(v.filter).filter((f) => !q || f.path.toLowerCase().includes(q));
  $('#viewTitle').textContent = v.title;
  $('#viewSub').textContent = v.sub;
  $('#dropzone').hidden = state.view === 'bin';
  $('#empty').hidden = rows.length > 0;
  $('#emptyTitle').textContent = q ? 'No matches' : v.empty[0];
  $('#emptyText').textContent = q ? `Nothing matches “${q}”.` : v.empty[1];

  $('#fileRows').innerHTML = rows.map((f) => {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : '';
    const actions = state.view === 'bin'
      ? `<button class="icon-btn" data-act="undelete" title="Restore"><svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5"/></svg></button>
         <button class="icon-btn" data-act="purge" title="Delete forever"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`
      : `<a class="icon-btn" href="/api/files/${f.id}/content" title="Download" data-act="dl"><svg viewBox="0 0 24 24"><path d="M12 4v12m0 0 5-5m-5 5-5-5M4 20h16"/></svg></a>`;
    return `<tr data-id="${f.id}" class="${f.id === state.selected ? 'selected' : ''}">
      <td><div class="name-cell">${iconHtml(f.name)}<span class="nm" title="${esc(f.path)}"><span class="dir">${esc(dir)}</span>${esc(f.name)}</span>
        ${f.conflictOf ? '<span class="badge warn">Conflict</span>' : ''}</div></td>
      <td>${fmtTime(f.deletedAt || f.updatedAt)}</td>
      <td>${esc(f.device)}</td>
      <td class="num"><span class="badge v">v${f.version}</span></td>
      <td class="num">${fmtBytes(f.size)}</td>
      <td><div class="row-actions">${actions}</div></td>
    </tr>`;
  }).join('');
}

// ---------------- upload (client-side chunking + delta sync) ----------------
async function uploadBytes(path, bytes, baseVersion = null) {
  const t = toast(`<div class="t-row"><b>${esc(path)}</b></div><div class="t-sub">Chunking ${fmtBytes(bytes.length)} locally…</div>
    <div class="bar"><i class="reused" style="width:0"></i><i class="sent" style="width:0"></i></div>`, '', 0);
  const sub = t.querySelector('.t-sub');
  try {
    const chunks = await chunkAndHash(bytes, sha256);
    const session = await api('POST', '/api/uploads', {
      path, baseVersion, device: DEVICE, chunks: chunks.map(({ hash, size }) => ({ hash, size })),
    });
    const total = session.uniqueChunks || 1;
    const reusedPct = (session.reused / total) * 100;
    t.querySelector('.reused').style.width = `${reusedPct}%`;
    const byHash = new Map(chunks.map((c) => [c.hash, c]));
    let done = 0;
    const queue = [...session.missing];
    sub.textContent = `${session.reused}/${total} chunks already on server · uploading ${queue.length}`;

    // 4 parallel chunk uploads, each retried with backoff -> resumable on flaky networks
    const worker = async () => {
      while (queue.length) {
        const h = queue.shift();
        const c = byHash.get(h);
        for (let attempt = 0; ; attempt++) {
          try {
            await api('PUT', `/api/uploads/${session.uploadId}/chunks/${h}`, bytes.slice(c.offset, c.offset + c.size), true);
            break;
          } catch (e) {
            if (attempt >= 3) throw e;
            await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
          }
        }
        done++;
        t.querySelector('.sent').style.width = `${(done / total) * 100}%`;
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    const result = await api('POST', `/api/uploads/${session.uploadId}/commit`);
    t.remove();
    const saved = chunks.filter((c) => !session.missing.includes(c.hash)).reduce((a, c) => a + c.size, 0);
    if (result.conflict) {
      toast(`<div class="t-row">⚠️ <b>Conflict on ${esc(path)}</b></div><div class="t-sub">Someone changed it while you were editing. Your version was saved as “${esc(result.conflict.copyPath)}”.</div>`, 'warn', 9000);
    } else if (result.unchanged) {
      toast(`<div class="t-row">✓ <b>${esc(path)}</b></div><div class="t-sub">No changes – nothing uploaded.</div>`);
    } else {
      toast(`<div class="t-row">✓ <b>${esc(path)}</b> · v${result.file.version}</div>
        <div class="t-sub">Sent ${session.missing.length} of ${session.totalChunks} chunks · skipped ${fmtBytes(saved)} already in the cloud</div>`);
    }
    return result;
  } catch (e) {
    t.remove();
    toast(`<div class="t-row">✖ <b>Upload failed</b></div><div class="t-sub">${esc(e.message)}</div>`, 'err', 8000);
    throw e;
  }
}

async function uploadFiles(fileList) {
  for (const f of fileList) {
    const existing = state.all.find((x) => x.path === f.name && !x.deletedAt);
    await uploadBytes(f.name, new Uint8Array(await f.arrayBuffer()), existing ? existing.version : null).catch(() => {});
  }
}

// ---------------- details drawer ----------------
async function openDetails(id, keepPicks = false) {
  state.selected = id;
  if (!keepPicks) state.picked = [];
  const f = await api('GET', `/api/files/${id}`);
  state.detail = f;
  $('#details').classList.add('open');
  $('#details').setAttribute('aria-hidden', 'false');
  $('#dIcon').outerHTML = iconHtml(f.name, true).replace('<div ', '<div id="dIcon" ');
  $('#dName').textContent = f.name;
  $('#dPath').textContent = `/${f.path} · ${fmtBytes(f.size)}`;
  $('#dDownload').href = `/api/files/${f.id}/content`;
  $('#dEdit').hidden = !isTextName(f.name) || !!f.deletedAt;
  $('#dDelete').hidden = !!f.deletedAt;

  const orig = f.conflictOf && state.all.find((x) => x.id === f.conflictOf);
  $('#dConflict').hidden = !f.conflictOf;
  if (f.conflictOf) {
    $('#dConflict').innerHTML = `<b>Conflicted copy.</b> This edit was made on <b>${esc(f.device)}</b> while
      ${orig ? `<a href="#" data-goto="${orig.id}">${esc(orig.name)}</a>` : 'the original'} was changed elsewhere.
      Merge what you need, then delete this copy.`;
  }

  $('#dVersions').innerHTML = f.versions.map((v, i) => `
    <li data-v="${v.v}" class="${state.picked.includes(v.v) ? 'picked' : ''}">
      <span class="node"></span>
      <div class="v-top"><b>Version ${v.v}</b>${i === 0 ? '<span class="badge ok">Current</span>' : ''}
        ${i > 0 && !f.deletedAt ? `<button class="v-restore" data-restore="${v.v}">Restore</button>` : ''}</div>
      <div class="v-meta">${fmtTime(v.createdAt)} · ${esc(v.device)} · ${fmtBytes(v.size)}</div>
      <div class="v-chips">
        <span class="chip">${v.chunkCount} chunk${v.chunkCount === 1 ? '' : 's'}</span>
        ${v.restoredFrom ? `<span class="chip">restored from v${v.restoredFrom}</span>`
          : `<span class="chip delta">${v.newChunks} uploaded · ${Math.max(0, v.chunkCount - v.newChunks)} reused</span>`}
      </div>
    </li>`).join('');
  updateCompareBtn();
  renderTable();
}

function closeDetails() {
  state.selected = null; state.detail = null;
  $('#details').classList.remove('open');
  $('#details').setAttribute('aria-hidden', 'true');
  renderTable();
}

function updateCompareBtn() {
  const btn = $('#compareBtn');
  btn.disabled = state.picked.length !== 2;
  btn.textContent = state.picked.length === 2
    ? `Compare v${Math.min(...state.picked)} → v${Math.max(...state.picked)}`
    : state.picked.length === 1 ? 'Pick one more version' : 'Compare selected versions';
}

async function showDiff() {
  const [from, to] = [Math.min(...state.picked), Math.max(...state.picked)];
  const f = state.detail;
  $('#diffTitle').textContent = `${f.name}: v${from} → v${to}`;
  $('#diffBody').innerHTML = '<div class="note">Computing diff…</div>';
  $('#diffStats').innerHTML = '';
  $('#diffModal').showModal();
  const d = await api('GET', `/api/files/${f.id}/diff?from=${from}&to=${to}`);
  if (d.binary) { $('#diffBody').innerHTML = '<div class="note">Binary file – line diff not available.</div>'; return; }
  $('#diffStats').innerHTML = `<span class="add">+${d.stats.added}</span><span class="del">−${d.stats.removed}</span>`;
  if (!d.hunks.length) { $('#diffBody').innerHTML = '<div class="note">These versions are identical.</div>'; return; }
  $('#diffBody').innerHTML = d.hunks.map((h) => {
    const first = h.ops[0];
    return `<div class="hunk-sep">@@ line ${first.oldNo ?? first.newNo} @@</div>` + h.ops.map((op) => `
      <div class="dl ${op.type}"><span class="ln">${op.oldNo ?? ''}</span><span class="ln">${op.newNo ?? ''}</span>
      <span class="sg">${op.type === 'add' ? '+' : op.type === 'del' ? '−' : ''}</span><span class="tx">${esc(op.line) || ' '}</span></div>`).join('');
  }).join('');
}

// ---------------- editor ----------------
async function openEditor(file) {
  if (file) {
    const res = await fetch(`/api/files/${file.id}/content`);
    $('#editText').value = await res.text();
    $('#editPath').value = file.path;
    $('#editPath').disabled = true;
    state.editing = { path: file.path, base: file.version };
    $('#editBase').textContent = `editing v${file.version}`;
  } else {
    $('#editText').value = '';
    $('#editPath').value = 'notes/untitled.txt';
    $('#editPath').disabled = false;
    state.editing = { path: null, base: null };
    $('#editBase').textContent = 'new file';
  }
  $('#editModal').showModal();
  $('#editText').focus();
}

async function saveEditor() {
  const path = state.editing.path || $('#editPath').value.trim();
  if (!path) return;
  const bytes = new TextEncoder().encode($('#editText').value);
  $('#editModal').close();
  const existing = !state.editing.path && state.all.find((x) => x.path === path && !x.deletedAt);
  const result = await uploadBytes(path, bytes, existing ? existing.version : state.editing.base).catch(() => null);
  if (result) await openDetails(result.file.id);
}

// ---------------- live sync (Server-Sent Events) ----------------
function connectLive() {
  const es = new EventSource('/api/events');
  es.onopen = () => { $('#live').classList.add('on'); $('#liveText').textContent = `Live sync on · ${DEVICE}`; };
  es.onerror = () => { $('#live').classList.remove('on'); $('#liveText').textContent = 'Reconnecting…'; };
  let pending = null;
  es.addEventListener('change', (e) => {
    const evt = JSON.parse(e.data);
    clearTimeout(pending);
    pending = setTimeout(async () => {
      await load();
      if (evt.file) document.querySelector(`tr[data-id="${evt.file.id}"]`)?.classList.add('flash');
    }, 120);
  });
}

// ---------------- events ----------------
$('#uploadBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = async (e) => { await uploadFiles(e.target.files); e.target.value = ''; };
$('#newFileBtn').onclick = () => openEditor(null);
$('#saveEdit').onclick = saveEditor;
$('#search').oninput = renderTable;
$('#closeDetails').onclick = closeDetails;
$('#compareBtn').onclick = showDiff;
$('#dEdit').onclick = () => openEditor(state.detail);
$('#dDelete').onclick = async () => { await api('DELETE', `/api/files/${state.detail.id}`); closeDetails(); };
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => b.closest('dialog').close()));

document.querySelectorAll('.nav-item').forEach((n) => (n.onclick = () => {
  document.querySelectorAll('.nav-item').forEach((x) => x.classList.toggle('active', x === n));
  state.view = n.dataset.view;
  closeDetails();
}));

$('#fileRows').onclick = async (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const act = e.target.closest('[data-act]')?.dataset.act;
  const id = tr.dataset.id;
  if (act === 'dl') return;
  if (act === 'undelete') {
    const f = await api('GET', `/api/files/${id}`);
    await api('POST', `/api/files/${id}/restore`, { version: f.versions[0].v });
    toast(`<div class="t-row">↩ <b>${esc(f.name)}</b> restored</div>`);
    return;
  }
  if (act === 'purge') {
    if (!confirm('Delete this file and all its versions forever? This cannot be undone.')) return;
    const r = await api('DELETE', `/api/files/${id}/purge`);
    toast(`<div class="t-row">🗑 Deleted forever</div><div class="t-sub">Garbage collector freed ${r.chunksRemoved} unreferenced chunk(s).</div>`);
    return;
  }
  openDetails(id);
};

$('#dVersions').onclick = async (e) => {
  const restore = e.target.closest('[data-restore]');
  if (restore) {
    await api('POST', `/api/files/${state.detail.id}/restore`, { version: Number(restore.dataset.restore) });
    toast(`<div class="t-row">↩ Restored v${restore.dataset.restore} as a new version</div>`);
    return;
  }
  const li = e.target.closest('li');
  if (!li) return;
  const v = Number(li.dataset.v);
  state.picked = state.picked.includes(v) ? state.picked.filter((x) => x !== v) : [...state.picked.slice(-1), v];
  document.querySelectorAll('#dVersions li').forEach((x) => x.classList.toggle('picked', state.picked.includes(Number(x.dataset.v))));
  updateCompareBtn();
};

$('#dConflict').onclick = (e) => {
  const a = e.target.closest('[data-goto]');
  if (a) { e.preventDefault(); openDetails(a.dataset.goto); }
};

const dz = $('#dropzone');
['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || !e.relatedTarget) dz.classList.remove('over'); }));
document.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files); });

document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) { e.preventDefault(); $('#search').focus(); }
  if (e.key === 'Escape' && !document.querySelector('dialog[open]')) closeDetails();
  if ((e.ctrlKey || e.metaKey) && e.key === 's' && $('#editModal').open) { e.preventDefault(); saveEditor(); }
});
setInterval(renderTable, 30_000); // keep "x min ago" fresh

load().catch((e) => toast(`<b>Could not reach server</b><div class="t-sub">${esc(e.message)}</div>`, 'err', 0));
connectLive();
