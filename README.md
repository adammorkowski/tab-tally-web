# Tab Tally on the web

The Tab Tally list as an ordinary web page, for browsers that can't run the extension (Brave on Android, for example). It reads and updates the same file in your private GitHub repository as the extension does. It holds no data itself: the list, the token and the passphrase are only stored in the browser you enter them in.

## Put it online (GitHub Pages)

1. Create a **public** repository, e.g. `tab-tally-web`: https://github.com/new (GitHub Pages needs a paid plan for private ones). It only contains this page's code, never your list.
2. On its page choose **uploading an existing file**, drag in everything from this folder, including the `icons` folder, and commit.
3. **Settings**, **Pages**: source **Deploy from a branch**, branch `main`, folder `/ (root)`, **Save**.
4. After a minute or two the page is at `https://your-name.github.io/tab-tally-web/`.

Any other web server works too, as long as the address is https (encryption isn't available to plain http pages). On a machine with Tailscale, `tailscale serve` gives you https inside your tailnet.

## On the phone

1. Open the address. The setup form opens by itself.
2. Enter the private data repository (`owner/repo`), a token and the passphrase, if your computers use one. **Create a token** opens GitHub's form with the right permission filled in; under Repository access pick **Only select repositories** and your data repository.
3. **Save**, then bookmark the page or add it to the home screen.

| Action | Result |
|---|---|
| Tap a title | Opens the page in a new tab |
| x and arrow | Opens the page and removes it from the tally |
| x | Removes the page. Undo for 5 seconds |
| **Sync**, **Forget everything on this device** | Removes the list, token and passphrase from this browser |

## Details

| Topic | Behaviour |
|---|---|
| When it syncs | When the page opens or comes back to the front, every 2 minutes while it's visible, and about 6 seconds after a change (at once when you leave the page) |
| Network | The page only contacts api.github.com (set in the Content-Security-Policy in `index.html`) and the server it's hosted on. No site icons, because they would have to come from a third party |
| Token | Stored unencrypted in the browser's site data. Use a separate one for the phone, so you can revoke it on its own. Other sites of yours under the same `your-name.github.io` address share that storage |
| Pages such as `chrome://settings` | Listed, but only open on a computer |

## Files

| File | Purpose |
|---|---|
| `index.html`, `web.css`, `web.js` | The page, phone styles, and stand-ins for the extension APIs |
| `list.js`, `list.css`, `store.js`, `ghsync.js`, `icons/` | Unchanged copies from the extension (1.7.0). To update, copy them over again |
