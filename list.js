// Tab Tally - the ranked list page. Reads storage directly; all edits go to the service worker.
import { loadView as loadBrowserView, byRank, LIMITS, OS_LABEL } from './store.js';
import { getMode, loadGitHubView, parseRepo, STORAGE_KEYS } from './ghsync.js';

const UNDO_MS = 5000;          // how long a removed row offers Undo

const $ = sel => document.querySelector(sel);
const listEl = $('#list');
const archiveEl = $('#archive');
const archiveBox = $('#archive-box');
const qEl = $('#q');
const toastEl = $('#toast');

let view = { mode: 'browser', synced: [], archive: [], bytesInUse: 0 };
let archiveRendered = false;

// Rows removed in the last few seconds: url -> { url, records, area, removedAt, timer, restoring }
const ghosts = new Map();

// ---------------------------------------------------------------- helpers

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const WEB = /^https?:/i;
const osName = os => OS_LABEL[os] ?? os;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fullDate = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

function hostOf(url) {
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(/:$/, '');
  } catch {
    return '';
  }
}

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const days = Math.floor(s / 86400);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
}

function faviconSrc(pageUrl) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', '32');
  return u.href;
}

function favicon(url) {
  const img = el('img', 'fav');
  img.alt = '';
  img.loading = 'lazy';
  img.src = faviconSrc(url);
  return img;
}

// Icons on the row buttons, drawn in the button's own colour.
const OPEN_ICON = 'M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5v3.25c0 .41-.34.75-.75.75h-8a.75.75 0 0 1-.75-.75v-8c0-.41.34-.75.75-.75H6.5';   // a box with an arrow leaving it
const OPEN_REMOVE_ICON = 'M1.5 8.5l6 6M7.5 8.5l-6 6M9.5 6.5 14 2M10 2h4v4';   // an x (removed) and an arrow (opened)

function icon(d, size) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  for (const [k, v] of Object.entries({
    d, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}

// Makes a link open the page in a new tab.
function linkTo(a, url) {
  if (WEB.test(url)) {
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  } else {
    a.href = '#';
    a.dataset.open = url;             // chrome://, file:// etc. have to be opened via the tabs API
  }
}

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(err => ({ ok: false, error: String(err?.message ?? err) }));
}

// ---------------------------------------------------------------- rendering

function whenText(e) {
  return ago(e.last) + (e.os ? ` · ${osName(e.os)}` : '');
}

function row(e, rank) {
  const li = el('li', e.points > 1 ? 'row multi' : 'row');
  li.dataset.url = e.url;
  li.dataset.search = `${e.title}\n${e.url}`.toLowerCase();

  const pts = el('span', 'pts', String(e.points));
  pts.title = `Closed ${plural(e.points, 'time')}`;

  const link = el('a', 'title', e.title || e.url);
  link.title = e.url;
  linkTo(link, e.url);

  const page = el('div', 'page');
  page.append(favicon(e.url), link, el('span', 'host', hostOf(e.url)));

  const when = el('span', 'when', whenText(e));
  when.dataset.ts = String(e.last);
  when.dataset.os = e.os;
  when.title = `Last closed ${fullDate.format(e.last)}${e.os ? ` on ${osName(e.os)}` : ''}`;

  const visit = el('a', 'visit');     // same as clicking the title: opens the page, keeps the entry
  visit.title = 'Open in a new tab (Ctrl/Cmd-click: open in the background)';
  visit.setAttribute('aria-label', `Open ${e.title || e.url}`);
  linkTo(visit, e.url);
  visit.append(icon(OPEN_ICON, 14));

  const open = el('button', 'open');
  open.type = 'button';
  open.title = 'Open in a new tab and remove from the tally (Ctrl/Cmd-click: open in the background)';
  open.setAttribute('aria-label', `Open ${e.title || e.url} and remove it`);
  open.append(icon(OPEN_REMOVE_ICON, 16));

  const del = el('button', 'del', '×');
  del.type = 'button';
  del.title = 'Remove from the tally';
  del.setAttribute('aria-label', `Remove ${e.title || e.url}`);

  const acts = el('div', 'acts');
  acts.append(visit, open, del);
  li.append(el('span', 'rank', String(rank)), pts, page, when, acts);
  return li;
}

// A just-removed row: stays in place with Undo and a countdown bar.
function ghostRow(g) {
  const e = g.records[0];
  const li = el('li', 'row ghost');
  li.dataset.url = g.url;
  li.dataset.search = `${e.title}\n${e.url}`.toLowerCase();
  li.style.setProperty('--undo-ms', `${UNDO_MS}ms`);
  li.style.setProperty('--elapsed', `${Math.min(UNDO_MS, Date.now() - g.removedAt)}ms`);

  const page = el('div', 'page');
  page.append(favicon(e.url), el('span', 'title', e.title || e.url), el('span', 'host', g.kind === 'opened' ? 'opened, removed' : 'removed'));

  const undo = el('button', 'undo', 'Undo');
  undo.type = 'button';
  undo.title = 'Put it back with its points (Ctrl/Cmd+Z)';

  li.append(el('span', 'rank', ''), el('span', 'pts', String(e.points)), page, undo, el('span', 'spacer'));
  return li;
}

function fill(target, entries, area) {
  const live = new Set(entries.map(e => e.url));
  const items = entries.map(e => ({ e }));
  for (const g of ghosts.values()) {
    if (g.area === area && !live.has(g.url)) items.push({ e: g.records[0], g });
  }
  items.sort((a, b) => byRank(a.e, b.e));
  const frag = document.createDocumentFragment();
  let rank = 0;
  for (const it of items) frag.append(it.g ? ghostRow(it.g) : row(it.e, ++rank));
  target.replaceChildren(frag);
}

const ghostCount = area => [...ghosts.values()].filter(g => g.area === area).length;

function render() {
  fill(listEl, view.synced, 'synced');

  const archiveSize = view.archive.length;
  archiveBox.hidden = archiveSize + ghostCount('archive') === 0;
  $('#archive-count').textContent = `(${archiveSize})`;
  archiveRendered = false;
  if (archiveBox.open) renderArchive();
  else archiveEl.replaceChildren();

  $('#empty').hidden = view.synced.length + archiveSize + ghosts.size > 0;
  renderStats();
  applyFilter();
}

function renderArchive() {
  if (archiveRendered) return;
  fill(archiveEl, view.archive, 'archive');
  archiveRendered = true;
  applyFilter();
}

function syncSummary() {
  if (view.mode !== 'github') {
    const kb = bytes => `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
    return { text: `browser sync: ${kb(view.bytesInUse)} of ${kb(LIMITS.quotaBytes)}, room for about ${Math.round(LIMITS.items / 100) * 100} pages` };
  }
  const st = view.status ?? {};
  if (st.error) return { text: `GitHub sync problem: ${st.error}`, warn: true };
  if (st.pending) return { text: `GitHub: ${plural(st.pending, 'change')} waiting to upload to ${view.repo}` };
  if (st.lastSync) return { text: `synced with GitHub ${view.repo} ${ago(st.lastSync)}` };
  return { text: `GitHub ${view.repo}: not synced yet` };
}

function renderStats() {
  const n = view.synced.length;
  const points = view.synced.reduce((sum, e) => sum + e.points, 0);
  const sync = syncSummary();
  const status = el('button', sync.warn ? 'sync-status warn' : 'sync-status', sync.text);
  status.type = 'button';
  status.title = 'Sync settings';
  status.addEventListener('click', openSyncDialog);
  $('#stats').replaceChildren(`${plural(n, 'page')} \u00b7 ${plural(points, 'point')} \u00b7 `, status);
  document.title = n ? `Tab Tally (${n})` : 'Tab Tally';
  renderFooter();
}

let thisOs = '';
let isBrave = false;
function renderFooter() {
  const machine = thisOs ? `This machine: ${osName(thisOs)}. ` : '';
  $('#foot').textContent = view.mode === 'github'
    ? `${machine}The list syncs through the private GitHub repository ${view.repo} (${view.path}); its history keeps every earlier version. ` +
      'Each machine needs the same repository, token and passphrase in Sync.'
    : `${machine}The list syncs through ${isBrave ? 'Brave Sync (same sync chain, Extensions on)' : 'Chrome sync (same Google account, Extensions sync on)'}. ` +
      'Removing the extension deletes the synced list on every machine, so export first; to update, use Reload instead.';
}

function applyFilter() {
  const terms = qEl.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let visibleSynced = 0;
  for (const li of listEl.children) {
    const hit = terms.every(t => li.dataset.search.includes(t));
    li.hidden = !hit;
    if (hit) visibleSynced += 1;
  }
  for (const li of archiveEl.children) li.hidden = !terms.every(t => li.dataset.search.includes(t));
  $('#nomatch').hidden = !terms.length || visibleSynced > 0 || !listEl.children.length;
}

function refreshTimes() {
  for (const node of document.querySelectorAll('.when')) {
    node.textContent = whenText({ last: Number(node.dataset.ts), os: node.dataset.os });
  }
}

async function loadView() {
  if (await getMode() === 'github') return loadGitHubView();
  return { mode: 'browser', ...(await loadBrowserView()) };
}

async function refresh() {
  view = await loadView();
  render();
}

// ---------------------------------------------------------------- toast (messages)

let toastTimer;
function toast(text) {
  toastEl.replaceChildren(el('span', '', text));
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 6000);
}

// ---------------------------------------------------------------- remove and undo

async function removeEntry(url, area, kind = 'removed') {
  if (ghosts.has(url)) return;
  const entry = (area === 'archive' ? view.archive : view.synced).find(e => e.url === url);
  if (!entry) return;
  const g = { url, area, kind, records: [entry], removedAt: Date.now(), timer: setTimeout(() => expire(url), UNDO_MS) };
  ghosts.set(url, g);
  view.synced = view.synced.filter(e => e.url !== url);    // show the change at once
  view.archive = view.archive.filter(e => e.url !== url);
  render();

  const res = await send({ type: 'remove', urls: [url] });
  if (!res?.ok) {
    clearTimeout(g.timer);
    ghosts.delete(url);
    toast(`Could not remove: ${res?.error ?? 'unknown error'}`);
    await refresh();
    return;
  }
  if (res.result?.length) g.records = res.result;          // exactly what was deleted
}

// Opens the page in a new tab, then removes it from the tally (Undo puts the entry back;
// the tab stays open either way).
async function openAndRemove(url, area, background) {
  if (ghosts.has(url)) return;
  try {
    await chrome.tabs.create({ url, active: !background });
  } catch (err) {
    toast(`Could not open the page: ${err?.message ?? err}`);
    return;
  }
  await removeEntry(url, area, 'opened');
}

function expire(url) {
  const g = ghosts.get(url);
  if (!g || g.restoring) return;
  ghosts.delete(url);
  render();
}

async function undo(url) {
  const g = ghosts.get(url);
  if (!g || g.restoring) return;
  g.restoring = true;
  clearTimeout(g.timer);
  const res = await send({ type: 'merge', entries: g.records, toArchive: g.area === 'archive' && view.mode !== 'github' });
  ghosts.delete(url);
  if (!res?.ok) toast(`Undo failed: ${res?.error ?? 'unknown error'}`);
  await refresh();
}

function undoLatest() {
  const latest = [...ghosts.values()].filter(g => !g.restoring).sort((a, b) => b.removedAt - a.removedAt)[0];
  if (latest) undo(latest.url);
  return Boolean(latest);
}

function onListClick(ev) {
  const li = ev.target.closest('.row');
  if (!li) return;
  const area = li.parentElement === archiveEl ? 'archive' : 'synced';
  if (ev.target.closest('.del')) {
    if (ev.type === 'click') removeEntry(li.dataset.url, area);
    return;
  }
  if (ev.target.closest('.open')) {
    if (ev.type === 'click' || ev.button === 1) {
      ev.preventDefault();
      openAndRemove(li.dataset.url, area, ev.ctrlKey || ev.metaKey || ev.button === 1);
    }
    return;
  }
  if (ev.target.closest('.undo')) {
    if (ev.type === 'click') undo(li.dataset.url);
    return;
  }
  const special = ev.target.closest('a[data-open]');
  if (special && (ev.type === 'click' || ev.button === 1)) {
    ev.preventDefault();
    const background = ev.ctrlKey || ev.metaKey || ev.button === 1;
    chrome.tabs.create({ url: special.dataset.open, active: !background });
  }
}

// ---------------------------------------------------------------- export / import / clear

const toIso = ms => new Date(ms).toISOString();
const exportRecord = e => ({ url: e.url, title: e.title, points: e.points, lastClosed: toIso(e.last), device: e.os });

async function doExport() {
  const v = await loadView();
  const data = {
    app: 'tab-tally',
    version: 1,
    exported: new Date().toISOString(),
    pages: v.synced.map(exportRecord),
    archive: v.archive.map(exportRecord),
  };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tab-tally-${new Date().toLocaleDateString('sv')}.json`;   // local YYYY-MM-DD
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function toMs(value) {
  if (typeof value === 'number') return value;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

// Accepts a Tab Tally export, a plain JSON array, or OneTab-style "URL | Title" lines.
function parseImport(text) {
  text = text.replace(/^\uFEFF/, '');
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  if (json !== undefined) {
    const list = Array.isArray(json) ? json : [...(json.pages ?? []), ...(json.archive ?? [])];
    return list.map(o => ({
      url: o?.url,
      title: o?.title ?? '',
      points: o?.points ?? o?.count ?? 1,
      last: toMs(o?.lastClosed ?? o?.last),
      os: o?.device ?? o?.os ?? '',
    }));
  }
  // OneTab lists newest first; a URL listed several times was saved several times.
  const now = Date.now();
  const byUrl = new Map();
  text.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^[a-z][a-z0-9+.-]*:\/\//i.test(line))
    .forEach((line, i) => {
      const cut = line.indexOf(' | ');
      const url = cut < 0 ? line : line.slice(0, cut);
      const seen = byUrl.get(url);
      if (seen) seen.points += 1;
      else byUrl.set(url, { url, title: cut < 0 ? '' : line.slice(cut + 3), points: 1, last: now - i, os: '' });
    });
  return [...byUrl.values()];
}

async function doImport(file) {
  const entries = parseImport(await file.text());
  if (!entries.length) return toast('Nothing to import in that file.');
  const res = await send({ type: 'merge', entries });
  toast(res?.ok ? `Imported ${plural(res.result, 'page')}.` : `Import failed: ${res?.error ?? 'unknown error'}`);
}

async function doClear() {
  const total = view.synced.length + view.archive.length;
  if (!total) return;
  const ok = confirm(`Delete all ${plural(total, 'saved page')}?\n\nThis also empties the list on your other synced machines. Use Export first if you might want it back.`);
  if (!ok) return;
  const res = await send({ type: 'clear' });
  if (!res?.ok) toast(`Clear failed: ${res?.error ?? 'unknown error'}`);
}

// ---------------------------------------------------------------- sync settings

const dlg = $('#sync-dialog');
const ghFields = $('#gh-fields');
const syncMsg = $('#sync-msg');
let savedMode = 'browser';

function setSyncMsg(text, kind = '') {
  syncMsg.textContent = text;
  syncMsg.className = `sync-msg ${kind}`;
}

function chosenMode() {
  return dlg.querySelector('input[name="mode"]:checked')?.value ?? 'browser';
}

function updateSyncForm() {
  const github = chosenMode() === 'github';
  ghFields.hidden = !github;
  $('#sync-now').hidden = savedMode !== 'github';
  $('#sync-save').textContent = github === (savedMode === 'github') ? 'Save' : (github ? 'Switch to GitHub' : 'Switch to browser sync');
}

function busy(on) {
  for (const b of dlg.querySelectorAll('button')) b.disabled = on;
}

async function openSyncDialog() {
  savedMode = await getMode();
  const { gh = {} } = await chrome.storage.local.get('gh');
  dlg.querySelector(`input[name="mode"][value="${savedMode}"]`).checked = true;
  $('#gh-repo').value = gh.repo ?? '';
  $('#gh-token').value = gh.token ?? '';
  $('#gh-pass').value = gh.passphrase ?? '';
  $('#gh-path').value = gh.path && gh.path !== 'tab-tally.json' ? gh.path : '';
  $('#gh-branch').value = gh.branch ?? '';
  $('#gh-pass').type = 'password';
  $('#gh-pass-show').textContent = 'Show';
  const sync = syncSummary();
  setSyncMsg(savedMode === 'github' ? sync.text : '', sync.warn ? 'warn' : '');
  updateSyncForm();
  if (!dlg.open) dlg.showModal();
}

async function saveSync() {
  const mode = chosenMode();
  if (mode === 'browser') {
    if (savedMode !== 'github') return dlg.close();
    if (!confirm('Switch this machine back to browser sync?\n\nThe current list is copied into browser sync storage. The GitHub file stays as it is.')) return;
    busy(true);
    setSyncMsg('Switching...');
    const res = await send({ type: 'github-disable' });
    busy(false);
    if (!res?.ok) return setSyncMsg(`Could not switch: ${res?.error ?? 'unknown error'}`, 'warn');
    savedMode = 'browser';
    updateSyncForm();
    return setSyncMsg(`Switched to browser sync, ${plural(res.result, 'page')} copied over.`, 'ok');
  }
  const settings = {
    repo: $('#gh-repo').value,
    token: $('#gh-token').value.trim(),
    passphrase: $('#gh-pass').value,
    path: $('#gh-path').value.trim(),
    branch: $('#gh-branch').value.trim(),
  };
  if (!parseRepo(settings.repo)) return setSyncMsg('Repository should look like owner/name.', 'warn');
  if (!settings.token) return setSyncMsg('Paste the access token.', 'warn');
  busy(true);
  setSyncMsg('Checking the repository...');
  const res = await send({ type: 'github-enable', settings });
  busy(false);
  if (!res?.ok) return setSyncMsg(res?.error ?? 'Something went wrong.', 'warn');
  savedMode = 'github';
  updateSyncForm();
  const { pagesInRepo, syncError } = res.result;
  const found = pagesInRepo ? `found ${plural(pagesInRepo, 'page')} there and merged them with this list` : 'the list will be saved there';
  if (syncError) setSyncMsg(`Saved (${found}), but the first sync failed: ${syncError}`, 'warn');
  else setSyncMsg(`Connected to ${parseRepo(settings.repo)}: ${found}.`, 'ok');
}

async function syncNow() {
  busy(true);
  setSyncMsg('Syncing...');
  const res = await send({ type: 'github-sync' });
  busy(false);
  setSyncMsg(res?.ok ? 'Synced just now.' : `Sync failed: ${res?.error ?? 'unknown error'}`, res?.ok ? 'ok' : 'warn');
}

// ---------------------------------------------------------------- wiring

for (const list of [listEl, archiveEl]) {
  list.addEventListener('click', onListClick);
  list.addEventListener('auxclick', onListClick);
}
archiveBox.addEventListener('toggle', () => { if (archiveBox.open) renderArchive(); });

qEl.addEventListener('input', applyFilter);
document.addEventListener('keydown', ev => {
  const inFilter = document.activeElement === qEl;
  if (ev.key === '/' && !inFilter) {
    ev.preventDefault();
    qEl.focus();
    qEl.select();
  } else if (ev.key === 'Escape' && inFilter) {
    qEl.value = '';
    applyFilter();
    qEl.blur();
  } else if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === 'z' && !inFilter) {
    if (undoLatest()) ev.preventDefault();
  }
});

$('#export').addEventListener('click', doExport);
$('#import').addEventListener('click', () => $('#file').click());
$('#file').addEventListener('change', ev => {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  if (file) doImport(file);
});
$('#clear').addEventListener('click', doClear);
$('#sync').addEventListener('click', openSyncDialog);
$('#sync-close').addEventListener('click', () => dlg.close());
$('#sync-save').addEventListener('click', saveSync);
$('#sync-now').addEventListener('click', syncNow);
$('#gh-pass-show').addEventListener('click', () => {
  const show = $('#gh-pass').type === 'password';
  $('#gh-pass').type = show ? 'text' : 'password';
  $('#gh-pass-show').textContent = show ? 'Hide' : 'Show';
});
for (const radio of dlg.querySelectorAll('input[name="mode"]')) radio.addEventListener('change', updateSyncForm);

let pending;
const LOCAL_KEYS = new Set(['archive', ...STORAGE_KEYS]);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' || (area === 'local' && Object.keys(changes).some(k => LOCAL_KEYS.has(k)))) {
    clearTimeout(pending);
    pending = setTimeout(refresh, 60);
  }
});
setInterval(refreshTimes, 60_000);

// While the list is on screen, fetch changes from the other machines now and then.
// (Unchanged files cost nothing: GitHub answers 304 and doesn't count it against the rate limit.)
let lastPull = 0;
function pullIfVisible() {
  if (view.mode !== 'github' || document.visibilityState !== 'visible' || Date.now() - lastPull < 30_000) return;
  lastPull = Date.now();
  send({ type: 'github-sync' });
}
document.addEventListener('visibilitychange', pullIfVisible);
setInterval(pullIfVisible, 120_000);

Promise.all([
  chrome.runtime.getPlatformInfo().then(p => p.os, () => ''),
  Promise.resolve(navigator.brave?.isBrave?.()).then(Boolean, () => false),
]).then(([os, brave]) => {
  thisOs = os;
  isBrave = brave;
  renderFooter();
});

refresh().then(pullIfVisible);
