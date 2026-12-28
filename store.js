// Tab Tally - data layer shared by the service worker and the list page.
//
// chrome.storage.sync (Chrome syncs it to every machine signed in to the same Google account)
//   one key per page:  "e<hash>" -> [url, title, points, lastClosedMs, os]
//   Chrome resolves sync conflicts per key (last write wins), so one key per page means
//   two machines saving different pages never overwrite each other.
//
// chrome.storage.local (this machine only)
//   "archive" -> { url: [title, points, lastClosedMs, os] }
//   Overflow for the lowest-ranked pages once sync storage is full (~500 pages / 100 KB).

const sync = chrome.storage.sync;
const local = chrome.storage.local;

const KEY_PREFIX = 'e';
const ARCHIVE_KEY = 'archive';
const TITLE_MAX = 140;

export const LIMITS = Object.freeze({
  quotaBytes: sync.QUOTA_BYTES ?? 102400,
  items: (sync.MAX_ITEMS ?? 512) - 8,                    // a little headroom
  bytes: (sync.QUOTA_BYTES ?? 102400) - 3072,            // margin for accounting differences
  perItem: (sync.QUOTA_BYTES_PER_ITEM ?? 8192) - 512,
});

export const OS_LABEL = {
  mac: 'macOS', linux: 'Linux', win: 'Windows', cros: 'ChromeOS',
  android: 'Android', openbsd: 'OpenBSD', fuchsia: 'Fuchsia',
};

// Higher points first; equal points -> most recently closed first.
export function byRank(a, b) {
  return b.points - a.points || b.last - a.last || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0);
}

// ---------------------------------------------------------------- URLs

const OWN_PAGES = chrome.runtime.getURL('');
const NEW_TAB = /^(?:chrome:\/\/(?:newtab|new-tab-page)\b|chrome-search:\/\/|edge:\/\/newtab\b|brave:\/\/newtab\b|chrome:\/\/vivaldi-webui\/startpage|about:(?:blank|newtab)$)/i;

// New tab pages and Tab Tally's own pages get closed but are not worth saving.
export function isSaveable(url) {
  return Boolean(url) && !url.startsWith(OWN_PAGES) && !NEW_TAB.test(url) && !/^javascript:/i.test(url);
}

// A browser's new tab page (reopened by opening a new tab rather than by its URL).
export const isNewTab = url => NEW_TAB.test(url ?? '') && !/^about:blank$/i.test(url);

const TRACKING = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'yclid', 'twclid', 'ttclid',
  'mc_cid', 'mc_eid', 'igshid', '_hsenc', '_hsmi', 'mkt_tok', 'oly_anon_id', 'oly_enc_id',
]);

function isTrackingParam(pair) {
  let name = pair.split('=', 1)[0];
  try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch { /* keep raw */ }
  name = name.toLowerCase();
  return name.startsWith('utm_') || TRACKING.has(name);
}

// Drops tracking parameters (utm_*, fbclid, gclid...) so the same page shared through
// different links counts as one page. Everything else is left byte-for-byte as it was.
export function normalizeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return raw; }
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    if (u.search) {
      const parts = u.search.slice(1).split('&');
      const kept = parts.filter(p => p && !isTrackingParam(p));
      if (kept.length !== parts.length) u.search = kept.join('&');
    } else if (u.href.split('#')[0].endsWith('?')) {
      u.search = '';
    }
  }
  const href = u.href;
  return href.endsWith('#') ? href.slice(0, -1) : href;
}

export function cleanTitle(title, url) {
  let t = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!t || t === url) return '';
  const chars = Array.from(t);
  if (chars.length > TITLE_MAX) t = chars.slice(0, TITLE_MAX - 1).join('') + '…';
  return t;
}

// ---------------------------------------------------------------- sizes and keys

const encoder = new TextEncoder();
const utf8Len = s => encoder.encode(s).length;

// Chrome measures quota with its own JSON writer, which escapes "<" as \u003C and
// writes large numbers (timestamps) with a trailing ".0". Mirror that, plus slack.
const quotaSize = value => utf8Len(JSON.stringify(value).replace(/</g, '\\u003C')) + 4;

const encode = e => [e.url, e.title, e.points, e.last, e.os];
const entrySize = e => utf8Len(e.key) + quotaSize(encode(e));

// cyrb53 by bryc (public domain) - fast 53-bit string hash.
function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

// Same URL -> same key on every machine, so both machines update one record.
function makeKey(url, taken) {
  for (let seed = 0; ; seed++) {
    const key = KEY_PREFIX + cyrb53(url, seed).toString(36);
    if (!taken.has(key)) { taken.add(key); return key; }
  }
}

function decode(key, v) {
  if (!key.startsWith(KEY_PREFIX) || !Array.isArray(v) || typeof v[0] !== 'string') return null;
  const [url, title = '', points = 1, last = 0, os = ''] = v;
  return {
    key, url,
    title: String(title ?? ''),
    points: Math.max(1, Math.round(Number(points)) || 1),
    last: Number(last) || 0,
    os: String(os ?? ''),
  };
}

export const plain = e => ({ url: e.url, title: e.title, points: e.points, last: e.last, os: e.os });

// Combine two records of the same page without inflating its points.
export function absorb(into, from) {
  into.points = Math.max(into.points, from.points);
  if (from.last > into.last) {
    into.last = from.last;
    into.os = from.os || into.os;
    into.title = from.title || into.title;
  } else if (!into.title) {
    into.title = from.title;
  }
}

// ---------------------------------------------------------------- state

async function loadState() {
  const [raw, stored] = await Promise.all([sync.get(null), local.get(ARCHIVE_KEY)]);
  const st = {
    synced: new Map(),          // url -> entry (with key)
    archive: new Map(),         // url -> entry
    taken: new Set(),           // keys present in sync storage
    otherItems: 0, otherBytes: 0,
    dirty: new Set(),           // urls whose sync record must be written
    drop: new Set(),            // sync keys to remove
    archiveDirty: false,
  };
  for (const [key, value] of Object.entries(raw)) {
    st.taken.add(key);
    const e = decode(key, value);
    if (!e) {
      st.otherItems += 1;
      st.otherBytes += utf8Len(key) + quotaSize(value);
      continue;
    }
    const twin = st.synced.get(e.url);
    if (twin) {                 // same page under two keys: keep one
      absorb(twin, e);
      st.drop.add(e.key);
      st.dirty.add(twin.url);
      continue;
    }
    st.synced.set(e.url, e);
  }
  for (const [url, v] of Object.entries(stored[ARCHIVE_KEY] ?? {})) {
    const e = decode(KEY_PREFIX, [url, ...(Array.isArray(v) ? v : [])]);
    if (!e) continue;
    delete e.key;
    const live = st.synced.get(url);
    if (live) {                 // another machine re-added it: fold the archive copy in
      absorb(live, e);
      st.dirty.add(url);
      st.archiveDirty = true;
      continue;
    }
    st.archive.set(url, e);
  }
  return st;
}

function moveToArchive(st, e) {
  st.synced.delete(e.url);
  st.dirty.delete(e.url);
  if (e.key) st.drop.add(e.key);
  const a = plain(e);
  const prev = st.archive.get(e.url);
  if (prev) absorb(prev, a); else st.archive.set(e.url, a);
  st.archiveDirty = true;
}

function takeFromArchive(st, url) {
  const old = st.archive.get(url);
  if (!old) return null;
  st.archive.delete(url);
  st.archiveDirty = true;
  return old;
}

// Keep sync storage inside Chrome's quotas: the lowest-ranked pages move to the archive.
function fit(st, attempt) {
  const byteCap = LIMITS.bytes - attempt * 8192;
  const perItemCap = LIMITS.perItem - attempt * 1024;
  let items = st.otherItems;
  let bytes = st.otherBytes;
  const sized = [];
  for (const e of [...st.synced.values()]) {
    if (!e.key) e.key = makeKey(e.url, st.taken);
    const size = entrySize(e);
    if (size > perItemCap) { moveToArchive(st, e); continue; }   // too long for one sync item
    sized.push([e, size]);
    items += 1;
    bytes += size;
  }
  if (items <= LIMITS.items && bytes <= byteCap) return;
  sized.sort((x, y) => byRank(y[0], x[0]));                  // worst first
  for (const [e, size] of sized) {
    if (items <= LIMITS.items && bytes <= byteCap) break;
    moveToArchive(st, e);
    items -= 1;
    bytes -= size;
  }
}

async function write(st) {
  // Archive first, so a page is never only in memory while it leaves sync storage.
  if (st.archiveDirty) {
    const out = {};
    for (const e of st.archive.values()) out[e.url] = [e.title, e.points, e.last, e.os];
    await local.set({ [ARCHIVE_KEY]: out });
    st.archiveDirty = false;
  }
  if (st.drop.size) {
    await sync.remove([...st.drop]);
    st.drop.clear();
  }
  const payload = {};
  for (const url of st.dirty) {
    const e = st.synced.get(url);
    if (e) payload[e.key] = encode(e);
  }
  if (Object.keys(payload).length) await sync.set(payload);   // one write operation
  st.dirty.clear();
}

async function mutate(change) {
  const st = await loadState();
  const result = change(st);
  for (let attempt = 0; ; attempt++) {
    fit(st, attempt);
    try {
      await write(st);
      return result;
    } catch (err) {
      // Our size estimate was too optimistic: free more space and try again.
      if (attempt < 3 && /QUOTA_BYTES|MAX_ITEMS/.test(String(err?.message ?? err))) continue;
      throw err;
    }
  }
}

// ---------------------------------------------------------------- operations

// What a send changes, per page, so Undo can take it back later: the points it added, the
// last-closed time it left behind, and the record as it was before (null: a new page).
export function undoInfo(items, lookup) {
  const pages = new Map();
  for (const { url, ts } of items) {
    let p = pages.get(url);
    if (!p) {
      const e = lookup(url);
      const before = e ? { title: e.title, points: e.points, last: e.last, os: e.os } : null;
      if (e?.archived) before.archived = true;
      p = { url, added: 0, ts: e?.last ?? 0, before };
      pages.set(url, p);
    }
    p.added += 1;
    p.ts = Math.max(p.ts, ts);
  }
  return [...pages.values()];
}

// One send taken back from a page's record. Returns the record to keep, or null to drop it.
export function unsend(e, p) {
  const points = e.points - p.added;
  if (e.last !== p.ts) return { ...e, points: Math.max(1, points) };   // closed again since: that close stays
  if (!p.before) return points > 0 ? { ...e, points } : null;          // new with this send
  const { title, last, os } = p.before;
  return { ...e, points: Math.max(1, points), title, last, os };
}

// items: [{ url, title, ts, os }], already normalised. Each closed tab is one point.
// Returns what Undo needs (see undoInfo).
export function recordClosures(items) {
  return mutate(st => {
    const undo = undoInfo(items, url => st.synced.get(url) ??
      (st.archive.has(url) ? { ...st.archive.get(url), archived: true } : null));
    for (const { url, title, ts, os } of items) {
      let e = st.synced.get(url);
      if (!e) {
        const old = takeFromArchive(st, url);
        e = { key: null, url, title: old?.title ?? '', points: old?.points ?? 0, last: old?.last ?? 0, os: old?.os ?? '' };
        st.synced.set(url, e);
      }
      e.points += 1;
      if (ts >= e.last) { e.last = ts; e.os = os || e.os; }
      e.title = cleanTitle(title, url) || e.title;
      st.dirty.add(url);
    }
    return undo;
  });
}

// Undo of a send: takes its points back (see unsend). Pages removed since are left alone.
export function undoClosures(pages) {
  return mutate(st => {
    let n = 0;
    for (const p of pages ?? []) {
      const live = st.synced.get(p.url);
      const e = live ?? st.archive.get(p.url);
      if (!e) continue;
      n += 1;
      const back = e.last === p.ts ? p.before : null;       // untouched since the send
      const next = unsend(e, p);
      if (!live) {                                          // in this machine's archive
        if (next) st.archive.set(p.url, plain(next)); else st.archive.delete(p.url);
        st.archiveDirty = true;
      } else if (!next) {
        st.synced.delete(p.url);
        st.dirty.delete(p.url);
        st.drop.add(live.key);
      } else {
        Object.assign(live, plain(next));
        st.dirty.add(p.url);
        if (back?.archived) moveToArchive(st, live);        // it came out of the archive with that send
      }
    }
    return n;
  });
}

// Validates and normalises one record from an import, an undo or a synced file.
export function sanitize(raw) {
  if (!raw || typeof raw.url !== 'string') return null;
  const url = normalizeUrl(raw.url.trim());
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url) || !isSaveable(url)) return null;
  const last = Number(raw.last);
  return {
    url,
    title: cleanTitle(raw.title, url),
    points: Math.min(1e6, Math.max(1, Math.round(Number(raw.points)) || 1)),
    last: last > 0 ? Math.min(last, Date.now() + 864e5) : Date.now(),
    os: typeof raw.os === 'string' ? raw.os.slice(0, 12) : '',
  };
}

// Import and undo: duplicates keep the higher points and the newer date.
// toArchive puts pages back into this machine's archive (undo of an archived page).
export function mergeEntries(list, { toArchive = false } = {}) {
  return mutate(st => {
    const pages = new Set();
    for (const raw of list ?? []) {
      const inc = sanitize(raw);
      if (!inc) continue;
      pages.add(inc.url);
      if (toArchive && !st.synced.has(inc.url)) {
        const a = st.archive.get(inc.url);
        if (a) absorb(a, inc); else st.archive.set(inc.url, inc);
        st.archiveDirty = true;
        continue;
      }
      let e = st.synced.get(inc.url);
      if (!e) {
        const old = takeFromArchive(st, inc.url);
        e = old ? { key: null, ...old } : { key: null, ...inc };
        st.synced.set(inc.url, e);
      }
      absorb(e, inc);
      st.dirty.add(inc.url);
    }
    return pages.size;
  });
}

// Returns the removed records so the list page can offer Undo.
export function removeUrls(urls) {
  return mutate(st => {
    const removed = [];
    for (const url of urls ?? []) {
      const e = st.synced.get(url);
      if (e) {
        st.synced.delete(url);
        st.dirty.delete(url);
        st.drop.add(e.key);
        removed.push(plain(e));
      }
      const a = takeFromArchive(st, url);
      if (a) removed.push(a);
    }
    return removed;
  });
}

export async function clearAll() {
  const keys = Object.keys(await sync.get(null)).filter(k => k.startsWith(KEY_PREFIX));
  if (keys.length) await sync.remove(keys);
  await local.remove(ARCHIVE_KEY);
}

export async function loadView() {
  const [st, bytesInUse] = await Promise.all([loadState(), sync.getBytesInUse(null)]);
  return {
    synced: [...st.synced.values()].sort(byRank),
    archive: [...st.archive.values()].sort(byRank),
    bytesInUse,
  };
}
