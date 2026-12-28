// Tab Tally on the web - lets the extension's own list page run as an ordinary web page.
//
// list.js, store.js and ghsync.js are the extension's files, unchanged. They expect Chrome's
// extension APIs, so this file provides the few they use:
//   chrome.storage.local  -> this browser's localStorage (settings, last synced copy, pending changes)
//   chrome.storage.sync   -> empty (there is no browser sync here, only GitHub)
//   chrome.runtime / tabs -> what the extension's background worker does for the list page
// The page talks to api.github.com and nothing else (enforced by the policy in index.html).
(() => {
  const PREFIX = 'tab-tally:';
  const UPLOAD_DELAY = 6000;                       // just after the 5 s Undo, so an undone removal uploads nothing

  // ---------------------------------------------------------------- storage

  const read = key => {
    const text = localStorage.getItem(PREFIX + key);
    return text == null ? undefined : JSON.parse(text);
  };
  const listeners = [];
  const changed = keys => setTimeout(() => {
    showSetupState();
    const changes = Object.fromEntries(keys.map(k => [k, { newValue: read(k) }]));
    for (const fn of listeners) fn(changes, 'local');
  });
  const stored = () => Object.keys(localStorage).filter(k => k.startsWith(PREFIX)).map(k => k.slice(PREFIX.length));

  const local = {
    async get(keys) {
      const out = {};
      for (const k of keys == null ? stored() : [].concat(keys)) {
        const value = read(k);
        if (value !== undefined) out[k] = value;
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) localStorage.setItem(PREFIX + k, JSON.stringify(v));
      changed(Object.keys(items));
    },
    async remove(keys) {
      for (const k of [].concat(keys)) localStorage.removeItem(PREFIX + k);
      changed([].concat(keys));
    },
  };
  const nothing = { get: async () => ({}), set: async () => {}, remove: async () => {}, getBytesInUse: async () => 0 };

  addEventListener('storage', ev => {              // the page is open in another tab as well
    if (ev.key?.startsWith(PREFIX)) changed([ev.key.slice(PREFIX.length)]);
  });

  if (!read('syncMode')) localStorage.setItem(PREFIX + 'syncMode', '"github"');

  // ---------------------------------------------------------------- what the background worker does

  const github = () => import('./ghsync.js');
  let uploadTimer;
  const upload = async () => (await github()).ghSync().catch(() => {});   // errors show in the status line
  const uploadSoon = () => {
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(upload, UPLOAD_DELAY);
  };
  // Leaving the page (a link opened in a new tab, say): upload now, the browser may pause this tab.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && read('ghPending')?.length) {
      clearTimeout(uploadTimer);
      upload();
    }
  });

  const handlers = {
    'github-sync': gh => gh.ghSync(),
    async 'github-enable'(gh, { settings }) {
      const { cfg, pagesInRepo, encrypted } = await gh.ghCheck({ api: read('gh')?.api, ...settings });
      // Uploading with a passphrase would encrypt the file and lock the computers out.
      if (cfg.passphrase && pagesInRepo && !encrypted) throw new Error("The list on GitHub isn't encrypted. Leave the passphrase empty.");
      await gh.ghSync().catch(() => {});           // changes still waiting for the previous settings
      await gh.ghActivate(cfg, []);
      const syncError = await gh.ghSync().then(() => null, err => String(err?.message ?? err));
      return { pagesInRepo, syncError };
    },
    async remove(gh, { urls }) { const r = await gh.ghRemoveUrls(urls); uploadSoon(); return r; },
    async merge(gh, { entries }) { const r = await gh.ghMergeEntries(entries); uploadSoon(); return r; },
    async clear(gh) { await gh.ghClearAll(); uploadSoon(); },
  };

  // ---------------------------------------------------------------- the extension APIs

  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? 'android' : /iPhone|iPad/.test(ua) ? 'ios' : /Mac/.test(ua) ? 'mac'
    : /Windows/.test(ua) ? 'win' : /CrOS/.test(ua) ? 'cros' : 'linux';

  class CantOpen extends Error {}

  const api = {
    storage: { local, sync: nothing, onChanged: { addListener: fn => listeners.push(fn) } },
    runtime: {
      // '' is the extension's own address, which never matches a saved page here. Site icons come
      // from the browser in the extension; here they'd have to come from a third party, so: none.
      getURL: path => (path === '' ? 'chrome-extension://tab-tally/' : 'data:,'),
      getPlatformInfo: async () => ({ os }),
      async sendMessage(msg) {
        try {
          return { ok: true, result: await handlers[msg.type](await github(), msg) };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
    tabs: {
      async create({ url }) {
        if (!/^https?:/i.test(url)) throw new CantOpen('it only opens on a computer');
        window.open(url, '_blank', 'noopener');
      },
    },
  };
  Object.defineProperty(globalThis, 'chrome', { value: api, configurable: true, writable: true });

  // Two request headers the page can do without: GitHub's docs don't list the version header as
  // allowed from web pages, and without the ETag header there are no 304 answers to rely on.
  const browserFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (url, init = {}) => {
    const { 'X-GitHub-Api-Version': _version, 'If-None-Match': _etag, ...headers } = init.headers ?? {};
    return browserFetch(url, { ...init, headers });
  };

  // ---------------------------------------------------------------- the page

  function showSetupState() {
    document.documentElement.classList.toggle('not-set-up', !read('gh')?.repo);
  }
  showSetupState();

  // A tapped chrome:// or file:// page: list.js leaves the error to us.
  addEventListener('unhandledrejection', ev => {
    if (!(ev.reason instanceof CantOpen)) return;
    ev.preventDefault();
    const toast = document.querySelector('#toast');
    const text = document.createElement('span');
    text.textContent = `Could not open the page: ${ev.reason.message}`;
    toast.replaceChildren(text);
    toast.hidden = false;
    setTimeout(() => { toast.hidden = true; }, 5000);
  });

  addEventListener('load', () => {
    if (!isSecureContext) { document.querySelector('#insecure').hidden = false; return; }
    const openSetup = () => document.querySelector('#sync').click();
    const msg = document.querySelector('#sync-msg');      // no repository yet: nothing to say about it
    new MutationObserver(() => { if (msg.textContent.startsWith('GitHub :')) msg.textContent = ''; }).observe(msg, { childList: true });
    document.querySelector('#set-up').addEventListener('click', openSetup);
    document.querySelector('#forget').addEventListener('click', () => {
      if (!confirm('Remove the list, the token and the passphrase from this device?\n\nThe GitHub file and your other devices are not affected.')) return;
      for (const k of stored()) localStorage.removeItem(PREFIX + k);
      location.reload();
    });
    if (!read('gh')?.repo) openSetup();
  });
})();
