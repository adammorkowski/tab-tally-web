// Tab Tally - optional sync through one file in a private GitHub repository.
//
// The repo holds a single JSON file (default tab-tally.json). Each machine keeps, in
// chrome.storage.local:
//   ghState   - the last version of that file it has seen (pages, blob sha, ETag)
//   ghPending - its own changes that are not uploaded yet (closes, removals, imports, undos)
// The list shows ghState with ghPending replayed on top. A sync downloads the file,
// replays the pending changes onto it and uploads the result together with the blob sha
// it started from. If another machine uploaded in between, GitHub refuses (409) and the
// sync starts over from the newer file, so no machine overwrites another one's changes.
// With a passphrase the file is gzipped and encrypted (AES-256-GCM, PBKDF2-SHA256 key).

import { byRank, sanitize, absorb, plain, cleanTitle, undoInfo, unsend, OS_LABEL } from './store.js';

const local = chrome.storage.local;
const API = 'https://api.github.com';
const DEFAULT_PATH = 'tab-tally.json';
const ITERATIONS = 600000;

export const STORAGE_KEYS = ['syncMode', 'gh', 'ghState', 'ghPending', 'ghStatus'];

export class SyncError extends Error {
  constructor(message, kind = 'other') {
    super(message);
    this.kind = kind;            // 'network' (retry later), 'auth', 'config'
  }
}

export async function getMode() {
  const { syncMode } = await local.get('syncMode');
  return syncMode === 'github' ? 'github' : 'browser';
}

// Local edits and sync results must not interleave: one at a time.
let lockChain = Promise.resolve();
function withLock(fn) {
  const run = lockChain.then(() => fn());
  lockChain = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------- pages

// Stored compactly as { url: [title, points, lastClosedMs, os] }.
function toMap(obj) {
  const pages = new Map();
  for (const [url, v] of Object.entries(obj ?? {})) {
    if (Array.isArray(v)) pages.set(url, { url, title: v[0] ?? '', points: v[1] ?? 1, last: v[2] ?? 0, os: v[3] ?? '' });
  }
  return pages;
}

function fromMap(pages) {
  const out = {};
  for (const e of pages.values()) out[e.url] = [e.title, e.points, e.last, e.os];
  return out;
}

const clone = pages => new Map([...pages].map(([url, e]) => [url, { ...e }]));

const fingerprint = pages => JSON.stringify(
  [...pages.values()].map(e => [e.url, e.title, e.points, e.last, e.os]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

// Replays local changes on top of a version of the synced file.
export function applyOps(pages, ops) {
  const replayed = new Map();       // close op id -> url -> { before, ts }, so an Undo replayed with it is exact
  for (const op of ops ?? []) {
    if (op.t === 'close') {
      const touched = new Map();
      for (const it of op.items) {
        let e = pages.get(it.url);
        if (!touched.has(it.url)) touched.set(it.url, { before: e ? { ...e } : null });
        if (!e) {
          e = { url: it.url, title: '', points: 0, last: 0, os: '' };
          pages.set(it.url, e);
        }
        e.points += 1;
        if (it.ts >= e.last) { e.last = it.ts; e.os = it.os || e.os; }
        e.title = it.title || e.title;
        touched.get(it.url).ts = e.last;
      }
      replayed.set(op.id, touched);
    } else if (op.t === 'merge') {
      for (const inc of op.entries) {
        const e = pages.get(inc.url);
        if (e) absorb(e, inc); else pages.set(inc.url, { ...inc });
      }
    } else if (op.t === 'remove' || op.t === 'clear') {
      for (const url of op.t === 'clear' ? [...pages.keys()] : op.urls) {
        const e = pages.get(url);
        if (!e) continue;
        // Closed again on another machine after the removal: that close starts it afresh.
        if (e.last > op.ts) e.points = 1; else pages.delete(url);
      }
    } else if (op.t === 'unclose') {             // Undo of a send
      // If the send itself is in this replay too, undo against what it found on this version
      // of the file; once the send is uploaded, against the record as this machine saw it.
      const touched = replayed.get(op.of);
      for (const p of op.pages) {
        const e = pages.get(p.url);
        if (!e) continue;
        const next = unsend(e, { ...p, ...touched?.get(p.url) });
        if (next) pages.set(p.url, next); else pages.delete(p.url);
      }
    }
  }
  return pages;
}

export async function loadGitHubView() {
  const { gh, ghState, ghPending = [], ghStatus = {} } = await local.get(['gh', 'ghState', 'ghPending', 'ghStatus']);
  const pages = applyOps(toMap(ghState?.pages), ghPending);
  return {
    mode: 'github',
    synced: [...pages.values()].sort(byRank),
    archive: [],
    repo: gh?.repo ?? '',
    path: gh?.path || DEFAULT_PATH,
    status: { ...ghStatus, pending: ghPending.length },
  };
}

// ---------------------------------------------------------------- local changes

function enqueue(op) {
  return withLock(async () => {
    const { ghPending = [] } = await local.get('ghPending');
    ghPending.push({ id: crypto.randomUUID(), ...op });
    await local.set({ ghPending });
  });
}

// items: [{ url, title, ts, os }], already normalised. Each closed tab is one point.
// Returns what Undo needs (see undoInfo in store.js).
export async function ghRecordClosures(items) {
  const clean = items.map(it => ({ url: it.url, title: cleanTitle(it.title, it.url), ts: it.ts, os: it.os || '' }));
  if (!clean.length) return [];
  return withLock(async () => {
    const { ghState, ghPending = [] } = await local.get(['ghState', 'ghPending']);
    const pages = applyOps(toMap(ghState?.pages), ghPending);
    const id = crypto.randomUUID();
    const undo = undoInfo(clean, url => pages.get(url)).map(p => ({ ...p, op: id }));
    ghPending.push({ id, t: 'close', items: clean });
    await local.set({ ghPending });
    return undo;
  });
}

// Undo of a send. Before the send is uploaded the two cancel out and nothing is committed.
export async function ghUndoClosures(pages) {
  const clean = (pages ?? []).filter(p => typeof p?.url === 'string' && p.added > 0);
  if (clean.length) await enqueue({ t: 'unclose', of: clean.find(p => p.op)?.op ?? null, pages: clean });
  return clean.length;
}

// Import, undo and migration: duplicates keep the higher points and the newer date.
export async function ghMergeEntries(list) {
  const entries = [];
  const urls = new Set();
  for (const raw of list ?? []) {
    const e = sanitize(raw);
    if (e) { entries.push(e); urls.add(e.url); }
  }
  if (entries.length) await enqueue({ t: 'merge', entries });
  return urls.size;
}

// Returns the removed records so the list page can offer Undo.
export async function ghRemoveUrls(urls) {
  const want = new Set(urls ?? []);
  const removed = (await loadGitHubView()).synced.filter(e => want.has(e.url)).map(plain);
  if (removed.length) await enqueue({ t: 'remove', urls: removed.map(e => e.url), ts: Date.now() });
  return removed;
}

export async function ghClearAll() {
  await enqueue({ t: 'clear', ts: Date.now() });
}

// ---------------------------------------------------------------- settings

export function parseRepo(input) {
  const s = String(input ?? '').trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const m = s.match(/^(?:https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

const normPath = p => String(p ?? '').trim().replace(/^\/+/, '') || DEFAULT_PATH;

const sameTarget = (a, b) => Boolean(a && b) && a.repo === b.repo && normPath(a.path) === normPath(b.path) &&
  (a.branch || '') === (b.branch || '') && (a.passphrase || '') === (b.passphrase || '') && (a.api || '') === (b.api || '');

// Checks the repo, the token and the passphrase before anything is switched over.
export async function ghCheck(input) {
  const repo = parseRepo(input?.repo);
  if (!repo) throw new SyncError('The repository should look like owner/name', 'config');
  const token = String(input?.token ?? '').trim();
  if (!token) throw new SyncError('Paste a GitHub token', 'config');
  const cfg = {
    repo,
    token,
    passphrase: String(input?.passphrase ?? ''),
    path: normPath(input?.path),
    branch: String(input?.branch ?? '').trim(),
    ...(input?.api ? { api: String(input.api) } : {}),
  };
  const res = await call(cfg, `${apiBase(cfg)}/repos/${repo}`, { headers: { Accept: 'application/vnd.github+json' } });
  const info = await res.json();
  if (info.private !== true) throw new SyncError(`${repo} is public. Use a private repository.`, 'config');
  const remote = await fetchRemote(cfg, null);         // wrong passphrase or a broken file fails here
  return { cfg, pagesInRepo: remote.pages.size, encrypted: Boolean(remote.crypt) };
}

// Switches this machine to GitHub sync. Pages from the previous storage come along as an
// import, so a machine that joins later doesn't double anything already in the repo.
export async function ghActivate(cfg, carryOver) {
  await withLock(async () => {
    const { gh: prev, syncMode } = await local.get(['gh', 'syncMode']);
    const patch = { gh: cfg, syncMode: 'github', ghStatus: {} };
    if (!(syncMode === 'github' && sameTarget(prev, cfg))) {
      const entries = (carryOver ?? []).map(sanitize).filter(Boolean);
      patch.ghState = { pages: {}, sha: null, etag: null, crypt: null };
      patch.ghPending = entries.length ? [{ id: crypto.randomUUID(), t: 'merge', entries }] : [];
    }
    await local.set(patch);
  });
}

// Back to browser sync. Returns the pages so the caller can copy them over.
export async function ghDeactivate() {
  const view = await loadGitHubView();
  await withLock(async () => {
    await local.set({ syncMode: 'browser' });
    await local.remove(['ghState', 'ghPending', 'ghStatus']);
  });
  return view.synced;
}

// ---------------------------------------------------------------- GitHub API

const apiBase = cfg => String(cfg.api || API).replace(/\/+$/, '');
const fileUrl = cfg => `${apiBase(cfg)}/repos/${cfg.repo}/contents/${normPath(cfg.path).split('/').map(encodeURIComponent).join('/')}`;

async function call(cfg, url, init = {}, allow = []) {
  let res;
  try {
    res = await fetch(url, {
      cache: 'no-store',
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${cfg.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...init.headers,
      },
    });
  } catch {
    throw new SyncError('Could not reach GitHub (offline?)', 'network');
  }
  if (res.ok || res.status === 304 || allow.includes(res.status)) return res;
  let msg = '';
  try { msg = (await res.json()).message ?? ''; } catch { /* not JSON */ }
  if (res.status === 401) throw new SyncError('GitHub rejected the token (expired or revoked?)', 'auth');
  if (res.status === 429 || /rate limit/i.test(msg)) throw new SyncError('GitHub rate limit reached, will retry later', 'network');
  if (res.status === 403) throw new SyncError(`The token isn't allowed to use ${cfg.repo} (it needs Contents: Read and write)`, 'auth');
  if (res.status === 404) throw new SyncError(`Repository ${cfg.repo} not found, or the token has no access to it`, 'auth');
  if (res.status >= 500) throw new SyncError(`GitHub is having trouble (${res.status}), will retry later`, 'network');
  throw new SyncError(`GitHub error ${res.status}${msg ? `: ${msg}` : ''}`, 'other');
}

async function fetchRemote(cfg, known) {
  const url = fileUrl(cfg) + (cfg.branch ? `?ref=${encodeURIComponent(cfg.branch)}` : '');
  const headers = { Accept: 'application/vnd.github.object+json' };
  if (known?.etag && known?.sha) headers['If-None-Match'] = known.etag;
  const res = await call(cfg, url, { headers }, [404]);
  if (res.status === 304) return { unchanged: true };
  if (res.status === 404) {
    // No file. Make sure the repo itself is still reachable (a revoked token also gets 404)
    // before treating it as missing; a deleted file is then re-created from this machine's copy.
    await call(cfg, `${apiBase(cfg)}/repos/${cfg.repo}`);
    return { pages: toMap(known?.pages), sha: null, etag: null, crypt: null, missing: true };
  }
  const body = await res.json();
  if (body?.type !== 'file') throw new SyncError(`${normPath(cfg.path)} in ${cfg.repo} is not a file`, 'config');
  let b64 = body.content;
  if (!b64 || body.encoding !== 'base64') {       // files over 1 MB arrive without content
    const blob = await call(cfg, `${apiBase(cfg)}/repos/${cfg.repo}/git/blobs/${body.sha}`);
    b64 = (await blob.json()).content;
  }
  const file = await decodeFile(b64ToBytes(b64), cfg);
  return { ...file, sha: body.sha, etag: res.headers.get('ETag') };
}

async function putRemote(cfg, pages, sha, crypt) {
  const { bytes, crypt: usedCrypt } = await encodeFile(pages, cfg, crypt);
  const body = { message: `Tab Tally sync from ${await deviceName()}`, content: bytesToB64(bytes) };
  if (sha) body.sha = sha;
  if (cfg.branch) body.branch = cfg.branch;
  const res = await call(cfg, fileUrl(cfg), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, [409, 422]);
  if (res.status === 409) return { conflict: true };
  if (res.status === 422) {
    let msg = '';
    try { msg = (await res.json()).message ?? ''; } catch { /* not JSON */ }
    if (/sha/i.test(msg)) return { conflict: true };
    throw new SyncError(`GitHub refused the file: ${msg || 'unprocessable'}`, 'config');
  }
  const out = await res.json();
  return { sha: out?.content?.sha ?? null, crypt: usedCrypt };
}

async function deviceName() {
  try {
    const { os } = await chrome.runtime.getPlatformInfo();
    return OS_LABEL[os] ?? os;
  } catch {
    return 'a browser';
  }
}

// ---------------------------------------------------------------- sync

let inflight = null;
let again = false;

// One sync at a time. A request that arrives meanwhile makes it run once more afterwards,
// so changes made during an upload don't wait for the next timer.
export function ghSync() {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      let result;
      do {
        again = false;
        result = await runSync();
      } while (again);
      return result;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

async function runSync() {
  const { gh: cfg } = await local.get('gh');
  if (!cfg?.repo || !cfg?.token) return { skipped: true };
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { ghState: known = null, ghPending = [] } = await local.get(['ghState', 'ghPending']);
      const remote = await fetchRemote(cfg, known);
      const base = remote.unchanged ? toMap(known.pages) : remote.pages;
      let sha = remote.unchanged ? known.sha : remote.sha;
      let etag = remote.unchanged ? known.etag : remote.etag;
      let crypt = remote.unchanged ? known.crypt : remote.crypt;
      let pages = base;
      let pushed = false;
      const needsEncrypting = Boolean(cfg.passphrase) && !crypt && Boolean(sha);
      const recreate = Boolean(remote.missing) && base.size > 0;
      if (ghPending.length || needsEncrypting || recreate) {
        const next = applyOps(clone(base), ghPending);
        if (needsEncrypting || recreate || fingerprint(next) !== fingerprint(base)) {
          const put = await putRemote(cfg, next, sha, crypt);
          if (put.conflict) continue;                 // another machine was first: replay on its version
          pages = next;
          sha = put.sha;
          etag = null;
          crypt = put.crypt;
          pushed = true;
        }
      }
      if (!remote.unchanged || ghPending.length || pushed) {
        const state = { pages: fromMap(pages), sha, etag, crypt };
        await commitLocal(cfg, ghPending.map(op => op.id), state);
      }
      await setStatus({ lastSync: Date.now(), error: null, errorKind: null });
      return { pushed, pages: pages.size };
    }
    throw new SyncError('Another machine kept changing the file at the same time, will retry', 'network');
  } catch (err) {
    const error = err instanceof SyncError ? err : new SyncError(String(err?.message ?? err));
    await setStatus({ error: error.message, errorKind: error.kind, errorAt: Date.now() });
    throw error;
  }
}

async function commitLocal(cfg, appliedIds, state) {
  await withLock(async () => {
    const { gh: now, ghPending = [] } = await local.get(['gh', 'ghPending']);
    if (!sameTarget(now, cfg)) return;               // settings changed during the sync
    const done = new Set(appliedIds);
    await local.set({ ghState: state, ghPending: ghPending.filter(op => !done.has(op.id)) });
  });
}

async function setStatus(patch) {
  await withLock(async () => {
    const { ghStatus = {}, syncMode } = await local.get(['ghStatus', 'syncMode']);
    if (syncMode !== 'github') return;
    await local.set({ ghStatus: { ...ghStatus, ...patch } });
  });
}

// ---------------------------------------------------------------- file format

const utf8 = s => new TextEncoder().encode(s);

function toMs(value) {
  if (typeof value === 'number') return value;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

// Plain file: readable JSON, one page per line, ranked like the list.
// Encrypted file: the same JSON, gzipped and encrypted, wrapped in a small envelope.
async function encodeFile(pages, cfg, crypt) {
  const rows = [...pages.values()].sort(byRank).map(e => JSON.stringify({
    url: e.url, title: e.title, points: e.points, lastClosed: new Date(e.last).toISOString(), device: e.os,
  }));
  const json = `{"app":"tab-tally","version":1,"updated":${JSON.stringify(new Date().toISOString())},"pages":[\n${rows.join(',\n')}\n]}\n`;
  if (!cfg.passphrase) return { bytes: utf8(json), crypt: null };

  const salt = crypt?.salt ? b64ToBytes(crypt.salt) : crypto.getRandomValues(new Uint8Array(16));
  const iterations = crypt?.iterations ?? ITERATIONS;
  const key = await deriveKey(cfg.passphrase, salt, iterations);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await gzip(utf8(json))));
  const envelope = {
    app: 'tab-tally',
    version: 1,
    encrypted: { cipher: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', iterations, salt: bytesToB64(salt), iv: bytesToB64(iv) },
    data: bytesToB64(data),
  };
  return { bytes: utf8(`${JSON.stringify(envelope, null, 1)}\n`), crypt: { salt: bytesToB64(salt), iterations } };
}

async function decodeFile(bytes, cfg) {
  let json;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes).replace(/^\uFEFF/, ''));
  } catch {
    throw new SyncError(`${normPath(cfg.path)} in ${cfg.repo} is not valid JSON`, 'config');
  }
  let crypt = null;
  if (json?.encrypted) {
    if (!cfg.passphrase) throw new SyncError('The synced file is encrypted: enter its passphrase in Sync settings', 'config');
    const env = json.encrypted;
    const iterations = Math.min(5e6, Math.max(1e5, Number(env.iterations) || ITERATIONS));
    let clear;
    try {
      const key = await deriveKey(cfg.passphrase, b64ToBytes(env.salt), iterations);
      clear = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(env.iv) }, key, b64ToBytes(json.data)));
    } catch {
      throw new SyncError('Wrong passphrase: the synced file could not be decrypted', 'config');
    }
    try {
      json = JSON.parse(new TextDecoder().decode(await gunzip(clear)));
    } catch {
      throw new SyncError(`${normPath(cfg.path)} in ${cfg.repo} decrypted but is not valid data`, 'config');
    }
    crypt = { salt: env.salt, iterations };       // reused on upload, so every machine keeps one key
  }
  const pages = new Map();
  for (const r of Array.isArray(json?.pages) ? json.pages : []) {
    const e = sanitize({ url: r?.url, title: r?.title, points: r?.points, last: toMs(r?.lastClosed ?? r?.last), os: r?.device ?? r?.os });
    if (!e) continue;
    const prev = pages.get(e.url);
    if (prev) absorb(prev, e); else pages.set(e.url, e);
  }
  return { pages, crypt };
}

// ---------------------------------------------------------------- crypto and encoding helpers

let keyCache = null;

async function deriveKey(passphrase, salt, iterations) {
  const id = `${iterations}:${bytesToB64(salt)}`;
  if (keyCache?.id === id && keyCache.passphrase === passphrase) return keyCache.key;
  const base = await crypto.subtle.importKey('raw', utf8(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  keyCache = { id, passphrase, key };
  return key;
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
const gzip = bytes => pipe(bytes, new CompressionStream('gzip'));
const gunzip = bytes => pipe(bytes, new DecompressionStream('gzip'));

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function b64ToBytes(b64) {
  const s = atob(String(b64 ?? '').replace(/\s+/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
