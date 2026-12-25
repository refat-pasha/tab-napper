# Tab Napper

A Chrome extension that puts tabs you have stopped using to sleep, so they stop eating
your RAM, without closing them or losing your place.

When a tab has been inactive longer than the time you choose, Tab Napper asks Chrome to
**discard** it. The page's process is shut down and its memory is released. The tab stays
in the tab strip with its title and favicon, and Chrome reloads it the moment you click it.

No placeholder pages, no fake `chrome-extension://` URL, no history rewriting: this uses
Chrome's own tab discarding, the same mechanism behind Chrome's "Memory Saver".

---

## Install (2 minutes)

```bash
git clone https://github.com/refat-pasha/tab-napper.git
```

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the cloned `tab-napper` folder.
4. Pin Tab Napper to the toolbar so you can see the sleeping count.

No Chrome Web Store listing yet, so loading unpacked is the way in.

That is it. It starts working immediately with a 15 minute timer. Open the popup and pick
**5 min** if you want it to act sooner.

Works in Chrome and other Chromium browsers (Edge, Brave, Arc, Vivaldi) from the same
`chrome://extensions` page.

---

## What you will see

- **Toolbar badge** shows how many tabs are sleeping. It shows `off` when paused.
- **Popup** (click the icon)
  - how many tabs are sleeping, how many are open, and roughly how much RAM was released
    in this browser session
  - **Sleep all other tabs (N)**: puts every tab your rules allow to sleep right now, without
    waiting for the timer. The tab you are on always stays awake.
  - when every remaining tab is protected, the same button turns into **Sleep N protected tabs
    anyway** and a line above the list says what is holding them ("Kept awake: 3 pinned · 1
    playing audio"), so it is never a dead click.
  - a **Sleep after** picker (1 min up to 24 hours) for the automatic behaviour
  - a list of tabs with a moon button on each one you can sleep immediately
  - a master switch to pause everything instantly
- **Right click a page** → *Sleep all other tabs*, *Never sleep this site*.
- **Alt+Shift+S** sleeps every qualifying tab at once.
- **Settings** (popup → Settings) for the full set of rules and the never-sleep list.

Sleeping tabs look dimmed in the tab strip. Clicking one reloads it.

The button and the timer are two ways into the same rule set:

| | Automatic (timer) | **Sleep all other tabs** button |
| --- | --- | --- |
| Waits for the idle timer | yes | no, it acts immediately |
| Skips the current tab, pinned tabs, audio, drafts, allowlisted sites | yes | yes |
| Stops when you pause the extension | yes | yes, the button is disabled while paused |
| Can override pinned / audio / allowlist | - | only with the explicit "protected tabs anyway" press |

If you want one specific pinned or allowlisted tab to sleep anyway, click the moon button on
its row: a single explicit click is treated as an override for that tab only, and it still
refuses if the page holds text you have not submitted.

---

## What it never does by default

Each of these is a switch in Settings; the defaults are the careful ones:

| Protected | Why |
| --- | --- |
| The active tab of any window | You are looking at it. Taking it away would be hostile. |
| Pinned tabs | Usually pinned on purpose. |
| Tabs playing audio or video | Music, calls and videos keep running. |
| Tabs with text you have not submitted | A half-written message, comment or form. |
| Sites in your never-sleep list | Bank, mail, dashboards — whatever you add. |
| `chrome://` pages, extension pages, PDF viewers | Not discardable. |
| Tabs the site marked `autoDiscardable: false` | The page asked to stay. |

Typed text is detected by a tiny content script that watches input events, so a tab where
you actually typed something is skipped and the popup explains why. Tab Napper also refuses
a manual "sleep this tab" request in that case instead of silently throwing your draft away.

---

## Honest limitations

- **Memory is not literally zero.** A discarded tab keeps a few KB of tab-strip state, but
  its renderer process (tens to hundreds of MB) is gone. That is the whole win.
- **Clicking a sleeping tab reloads it.** Expect a short loading beat, and a page that
  starts scrolled to the top unless the site restores your position. Anything typed into
  that page after it was slept is lost on reload, which is why pages with unsaved input are
  protected.
- **Iframes and pre-existing tabs.** The input detector runs in the top frame only. For tabs
  that were already open when you installed the extension, the worker injects it at install
  time; pages Chrome will not script (chrome://, the Web Store, PDFs) are simply treated as
  clean.
- **One tab per window always stays awake**, because Chrome refuses to discard the active
  tab. With three windows you keep three tabs loaded.
- **The timer needs Chrome running.** No background daemon, no service outside the browser.
- **RAM numbers are approximate.** Chrome has no stable per-tab memory API, so the "freed"
  figure is measured from system available memory before and after a sweep. On Windows that
  measurement often comes back flat (the pages stay in standby), in which case the popup shows
  an estimate marked with "≈", based on about 50 MB per sleeping tab. Treat both as a
  direction, not an audit.
- **It is not a tab manager.** It will not close, group or archive old tabs. If 50 tabs of
  "read later" are the real problem, sleeping them makes the hardware happy; the list stays.

If Chrome's own **Memory Saver** is also on (`chrome://settings/performance`), both will
unload tabs. That is fine: tabs Chrome slept are counted in the badge too. Turn Memory Saver
off if you want only this extension deciding.

---

## Tuning it for a 50+ tab habit

1. Start at **15 minutes**. That is short enough to keep RAM down and long enough that you
   rarely wake a tab you were reading. When your laptop is struggling right now, hit
   **Sleep all other tabs** and the effect is immediate.
2. Move to **30 or 60 minutes** if you keep returning to tabs you slept five minutes ago.
3. Add the two or three sites you truly stay logged into — mail, a dashboard, a bank — to
   **Never sleep these sites** instead of disabling the extension.
4. Pin the handful of tabs that must stay live. Pinned tabs are exempt, so pinning is a
   natural "do not touch" marker. If even those should sleep, press the button once more when
   it offers "Sleep N protected tabs anyway".
   There is no "sleep this one tab" menu item on purpose: a right-click always targets the
   active tab of a window, and Chrome refuses to discard exactly that tab.
5. If a site keeps refusing to sleep, the popup says *sleep failed* on that row: Tab Napper
   backs off for 5 minutes, then 15, then an hour instead of fighting the page.

---

## How the pieces fit together

```
manifest.json        MV3 manifest
background.js        service worker: idle clocks, 1-minute alarm sweep, discarding, badge
shared.js            settings defaults, allowlist matching, the "may this tab sleep?" rule
content.js           reports unsaved input; answers a probe from the worker
popup.html/.css/.js  toolbar popup
options.html/.css/.js  settings page
icons/               generated PNGs
tests/               Node tests for the rules and the whole sweep (mock chrome API)
tools/               icon generator + real-browser smoke test (not shipped)
```

How a tab is chosen:

1. Every tab event (`onActivated`, `onCreated`, `onUpdated`, `windows.onFocusChanged`)
   refreshes that tab's `lastActive` in `chrome.storage.session`, so the clock survives
   service-worker shutdowns but resets when Chrome restarts.
2. Every minute a `chrome.alarms` alarm wakes the worker and sweeps.
3. A tab is a candidate when it is not active, not pinned/audible/dirty/allowlisted, accepts
   being discarded, and has been idle longer than your timer. Pressing **Sleep all other tabs**
   (or the moon on a row) runs the same check immediately, without the waiting part.
4. Chrome discards it. The worker verifies the tab really is discarded, so the counters and
   the backoff list never lie.
5. Activation resets the clock; the tab reloads by itself.

---

## Development

```bash
npm test                      # 48 Node tests: rules, allowlist, sweep, backoff, pause, bulk + forced sleep
npm run smoke                 # real Chrome end to end (about 2-3 minutes)
python tools/make-icons.py    # regenerate icons/*.png
```

The Chrome smoke test uses a throw-away profile, two local http fixture pages and the DevTools
protocol. It loads the extension, sets "sleep after 1 minute", waits for Chrome to actually
discard both tabs, checks the badge, then activates one tab and confirms the page is fetched
again. Add `--headed` to watch it happen.

Two things worth knowing about it:

- Chrome 137+ removed `--load-extension`, so the test uses the DevTools
  `Extensions.loadUnpacked` method with `--enable-unsafe-extension-debugging`. That method
  cannot resolve paths containing spaces, so the folder is copied to a temp directory first.
- It catches what unit tests cannot: the first run of this test found that
  `chrome.contextMenus.onShown` no longer exists in Chrome 159 and that one missing event was
  taking the whole service worker down. Listener registration is now defensive
  (`background.js` -> `on()`).

If Chrome is installed somewhere unusual, add the path to `CHROME_CANDIDATES` at the top of
`tools/smoke-test.mjs`.

### Packaging for the Web Store

Zip only the runtime files:

```bash
zip -r tab-napper.zip manifest.json background.js shared.js content.js \
  popup.html popup.css popup.js options.html options.css options.js icons package.json
```

Leave out `tests/` and `tools/`.

### Permissions, and why they are needed

| Permission | Used for |
| --- | --- |
| `tabs` | Reading tab URLs/titles/state, and `chrome.tabs.discard`. This is why Chrome warns that the extension can "read your browsing history". Nothing leaves your machine. |
| `storage` | `sync` for your settings, `session` for per-tab idle clocks (cleared when Chrome closes). |
| `alarms` | The once-a-minute sweep. |
| `contextMenus` | The right-click actions. |
| `scripting` | Injecting the input watcher into tabs that were already open at install time. |
| `system.memory` | Measuring the approximate RAM released. |
| `<all_urls>` | The input watcher must run on every site to protect drafts. |

No analytics, no network requests, no remote code.

---

## Troubleshooting

**Nothing gets slept.** Check the popup: it lists the reason on every row (*pinned*,
*playing audio*, *recently used*, *allowlisted*). Also confirm the switch is on and the timer
is not 24 h.

**A tab I use all day keeps sleeping.** Add its site to *Never sleep these sites*, or pin it.

**A page comes back at the top / logged out.** That is the page's own behaviour after a
reload; sites that keep scroll position server-side restore it, others do not. Add important
ones to the allowlist.

**The popup says the worker is not responding.** Open `chrome://extensions`, press the
reload arrow on Tab Napper, then try again.

**I want it gone.** Remove it from `chrome://extensions`; sleeping tabs reload when you click
them, so nothing is lost.
