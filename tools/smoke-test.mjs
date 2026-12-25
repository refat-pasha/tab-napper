/**
 * End-to-end smoke test in a real Chrome.
 *
 * Chrome 137+ removed the `--load-extension` command line switch, so this script
 * loads the extension through the DevTools protocol instead
 * (`Extensions.loadUnpacked`, needs `--enable-unsafe-extension-debugging`).
 * That method cannot resolve paths containing spaces, which is why the folder
 * is copied to a temporary directory when needed.
 *
 * What it proves:
 *   - the manifest loads and the worker starts
 *   - popup.html and options.html render with live data, without JS errors
 *   - a tab idle past the timer is really discarded by Chrome
 *   - the toolbar badge counts sleeping tabs
 *   - clicking a sleeping tab brings it back
 *
 *   node tools/smoke-test.mjs [--headed]
 *
 * Development tool, not part of the extension: leave tools/ and tests/ out when
 * you package for the Web Store.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  `${process.env.LOCALAPPDATA || ''}/Google/Chrome/Application/chrome.exe`,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADED = process.argv.includes('--headed');
const AUTO_SLEEP_TIMEOUT_MS = 200_000;

const log = (...args) => console.log('[smoke]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Chrome not found. Install Chrome or point the script at one.');
}

function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

/* ------------------------------------------------------------------ */
/* Minimal CDP client over Node's built-in WebSocket                   */
/* ------------------------------------------------------------------ */

async function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl);
  const pending = new Map();
  const problems = [];
  let nextId = 0;

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error(`cannot connect to ${wsUrl}`)), {
      once: true,
    });
  });

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.id && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }

    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params?.exceptionDetails;
      problems.push(detail?.exception?.description || detail?.text || 'exception');
    }
    if (message.method === 'Log.entryAdded' && message.params?.entry?.level === 'error') {
      problems.push(message.params.entry.text);
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      problems.push(
        (message.params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' '),
      );
    }
  });

  return {
    get problems() {
      return [...problems];
    },
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out`));
        }, 20_000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || 'evaluate failed');
      }
      return result.result?.value;
    },
    async enableLogging() {
      await this.send('Runtime.enable');
      await this.send('Log.enable');
    },
    close() {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/* ------------------------------------------------------------------ */

function serveFixturePages() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Fixture ${req.url}</title><h1>${req.url}</h1>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hits }));
  });
}

async function waitFor(description, fn, { timeoutMs = 20_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  fail(`timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

const listTargets = (port) => fetch(`http://127.0.0.1:${port}/json/list`).then((res) => res.json());
const versionInfo = (port) => fetch(`http://127.0.0.1:${port}/json/version`).then((res) => res.json());

async function launchChrome() {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-napper-profile-'));
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    // Required for Extensions.loadUnpacked; this throw-away profile is the
    // only place a debugger gets extension access.
    '--enable-unsafe-extension-debugging',
  ];
  if (HEADED) args.push('--window-position=-2400,-2400', '--window-size=1200,900');
  else args.unshift('--headless');
  args.push('about:blank');

  const child = spawn(findChrome(), args, { stdio: 'ignore', windowsHide: true });

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const port = await waitFor(
    'the DevTools port',
    () => {
      if (!fs.existsSync(portFile)) return null;
      const [first] = fs.readFileSync(portFile, 'utf8').split('\n');
      return Number(first) || null;
    },
    { timeoutMs: 25_000 },
  );

  const cleanup = () => {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    setTimeout(() => {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }, 1500);
  };

  return { port, cleanup, profileDir };
}

let tempExtensionCopy = null;

function copyExtensionToSpaceFreeDir() {
  const target = path.join(os.tmpdir(), 'tab-napper-load');
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(EXTENSION_DIR, target, { recursive: true });
  tempExtensionCopy = target;
  return target;
}

const toNativePath = (value) => (process.platform === 'win32' ? value.split('/').join('\\') : value);

/* ------------------------------------------------------------------ */

async function main() {
  const { port, cleanup } = await launchChrome();
  const { server, port: fixturePort, hits } = await serveFixturePages();

  try {
    log(`chrome on debug port ${port}`);
    const browser = await connectCdp((await versionInfo(port)).webSocketDebuggerUrl);

    const load = async (extensionPath) =>
      (await browser.send('Extensions.loadUnpacked', { path: toNativePath(extensionPath) })).id;

    let extensionPath = EXTENSION_DIR;
    let extensionId;
    try {
      extensionId = await load(extensionPath);
    } catch {
      log('the project path is not loadable (spaces?); copying to a temp folder');
      extensionPath = copyExtensionToSpaceFreeDir();
      extensionId = await load(extensionPath);
    }

    const registry = await browser.send('Extensions.getExtensions');
    const entry = registry.extensions.find((item) => item.id === extensionId);
    assert(entry, 'Chrome did not register the extension');
    log(`loaded "${entry.name}" v${entry.version} as ${extensionId}${HEADED ? ' (headed)' : ' (headless)'}`);
    assert(entry.enabled, 'the extension was loaded but is disabled');

    // Two real http pages; opening the popup afterwards takes the active slot,
    // so both fixtures become ordinary inactive tabs.
    const pageA = `http://127.0.0.1:${fixturePort}/a`;
    const pageB = `http://127.0.0.1:${fixturePort}/b`;
    await browser.send('Target.createTarget', { url: pageA });
    await browser.send('Target.createTarget', { url: pageB });

    const popupUrl = `chrome-extension://${extensionId}/popup.html`;
    await browser.send('Target.createTarget', { url: popupUrl });
    const popupTarget = await waitFor('the popup page', async () =>
      (await listTargets(port)).find((item) => item.url === popupUrl),
    );
    const popup = await connectCdp(popupTarget.webSocketDebuggerUrl);
    await popup.enableLogging();
    await sleep(1500);

    const expectedName = JSON.parse(
      fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'),
    ).name;
    const manifestName = await popup.evaluate('chrome.runtime.getManifest().name');
    assert(manifestName === expectedName, `wrong extension loaded: ${manifestName}`);
    log(`manifest reachable from a page: ${manifestName}`);

    const alarm = await waitFor('the sweep alarm', async () => {
      const raw = await popup.evaluate(
        "(async () => JSON.stringify(await chrome.alarms.get('tn-sweep')))()",
      );
      return raw && JSON.parse(raw).periodInMinutes === 1 ? raw : null;
    }, { timeoutMs: 15_000, intervalMs: 500 });
    log(`recurring alarm registered: ${alarm}`);

    const popupState = JSON.parse(
      await popup.evaluate(`JSON.stringify({
        total: document.getElementById('stat-total').textContent,
        rows: document.querySelectorAll('.row').length,
        status: document.getElementById('status-line').textContent,
        timer: document.getElementById('timeout').value,
        button: document.getElementById('sleep-now').textContent,
        disabled: document.getElementById('sleep-now').disabled,
      })`),
    );
    log(`popup rendered: ${JSON.stringify(popupState)}`);
    assert(Number(popupState.total) > 0, 'popup did not read any tabs');
    assert(popupState.rows > 0, 'popup tab list is empty');
    assert(
      /^Sleep all other tabs \(\d+\)$/.test(popupState.button),
      `button should offer a live count, got "${popupState.button}"`,
    );
    assert(popupState.disabled === false, 'the button should be usable right away');

    const saved = await popup.evaluate(
      "chrome.runtime.sendMessage({ type: 'tn:set-settings', patch: { idleMinutes: 1 } }).then(r => JSON.stringify(r.settings))",
    );
    assert(JSON.parse(saved).idleMinutes === 1, `settings were not saved: ${saved}`);
    log('idle timer set to 1 minute through the popup');

    const optionsUrl = `chrome-extension://${extensionId}/options.html`;
    await browser.send('Target.createTarget', { url: optionsUrl });
    const optionsTarget = await waitFor('the options page', async () =>
      (await listTargets(port)).find((item) => item.url === optionsUrl),
    );
    const options = await connectCdp(optionsTarget.webSocketDebuggerUrl);
    await options.enableLogging();
    await sleep(1500);

    const optionsState = JSON.parse(
      await options.evaluate(`JSON.stringify({
        enabled: document.getElementById('enabled').getAttribute('aria-checked'),
        preset: document.getElementById('preset').value,
        custom: document.getElementById('custom').value,
        status: document.getElementById('status').textContent,
      })`),
    );
    log(`options rendered: ${JSON.stringify(optionsState)}`);
    assert(optionsState.enabled === 'true', 'options switch did not reflect the setting');
    assert(optionsState.custom === '1', `options timer field wrong: ${optionsState.custom}`);

    log('waiting for the automatic alarm sweep to discard the inactive fixture tabs...');
    const startedAt = Date.now();
    const result = await waitFor(
      'the fixture tabs to be discarded',
      async () => {
        const raw = await popup.evaluate(
          `(async () => JSON.stringify((await chrome.tabs.query({})).map(t => ({ id: t.id, url: t.url, discarded: t.discarded, active: t.active }))))()`,
        );
        const tabs = JSON.parse(raw);
        const fixtures = tabs.filter((tab) => tab.url.startsWith(`http://127.0.0.1:${fixturePort}/`));
        const sleeping = fixtures.filter((tab) => tab.discarded);
        return fixtures.length >= 2 && sleeping.length >= 2 ? { tabs, fixtures, sleeping } : null;
      },
      { timeoutMs: AUTO_SLEEP_TIMEOUT_MS, intervalMs: 3000 },
    );
    log(
      `both fixture tabs were discarded after ${Math.round((Date.now() - startedAt) / 1000)}s: ` +
        result.sleeping.map((tab) => tab.id).join(', '),
    );

    const unusable = result.tabs.filter(
      (tab) => tab.discarded && !tab.url.startsWith('http://') && !tab.url.startsWith('file://'),
    );
    assert(unusable.length === 0, `a protected page was discarded: ${unusable.map((t) => t.url).join(', ')}`);

    // The badge is refreshed when the sweep finishes, a moment after the tabs
    // themselves flip to discarded.
    const badge = await waitFor(
      'the badge to count sleeping tabs',
      async () => {
        const raw = await popup.evaluate('chrome.action.getBadgeText({})');
        return Number(raw) >= 2 ? raw : null;
      },
      { timeoutMs: 20_000, intervalMs: 500 },
    );
    log(`toolbar badge reads "${badge}"`);

    const wakeTarget = result.sleeping[0].id;
    const reloadsBefore = hits.length;
    await popup.evaluate(`chrome.tabs.update(${wakeTarget}, { active: true })`);
    const woke = await waitFor(
      'the woken tab to reload',
      async () => {
        const tab = JSON.parse(
          await popup.evaluate(`(async () => JSON.stringify(await chrome.tabs.get(${wakeTarget})))()`),
        );
        return tab.discarded ? null : tab;
      },
      { timeoutMs: 20_000, intervalMs: 500 },
    );
    log(`tab ${wakeTarget} woke up (${woke.status})`);
    await waitFor(
      'the woken page to fetch again',
      () => hits.length > reloadsBefore,
      { timeoutMs: 15_000, intervalMs: 500 },
    );
    log('the woken page really loaded again from the server');

    // ---- "Sleep all other tabs" must not care about the timer -------------
    const popupTab = JSON.parse(
      await popup.evaluate(
        `(async () => JSON.stringify((await chrome.tabs.query({})).find(t => t.url === '${popupUrl}')))()`,
      ),
    );
    assert(popupTab?.id, 'could not find the popup page tab');
    await popup.evaluate(`chrome.tabs.update(${popupTab.id}, { active: true })`);
    await sleep(700);

    const timerOnly = JSON.parse(
      await popup.evaluate(
        "chrome.runtime.sendMessage({ type: 'tn:sleep-inactive' }).then(r => JSON.stringify(r.result))",
      ),
    );
    log(`a timer-only sweep slept ${timerOnly.suspended} tab(s): the woken tab is too fresh`);
    assert(timerOnly.suspended === 0, 'the idle timer must hold a tab used seconds ago');

    const bulk = JSON.parse(
      await popup.evaluate(
        "chrome.runtime.sendMessage({ type: 'tn:sleep-others' }).then(r => JSON.stringify(r.result))",
      ),
    );
    log(`"sleep all other tabs" slept ${bulk.suspended} tab(s) right away`);
    // the other fixture is still asleep from the timer phase, so the freshly
    // woken tab is the one this press has to take care of
    assert(bulk.suspended >= 1, `the woken tab should sleep on demand, got ${bulk.suspended}`);

    const after = JSON.parse(
      await popup.evaluate(`(async () => JSON.stringify({
        tabs: (await chrome.tabs.query({})).map(t => ({ id: t.id, url: t.url, discarded: t.discarded })),
        sleepable: (await chrome.runtime.sendMessage({ type: 'tn:snapshot' })).snapshot.sleepableNow,
      }))()`),
    );
    const afterById = new Map(after.tabs.map((tab) => [tab.id, tab]));
    // Chrome hands a discarded tab a new id, so match it by URL.
    const sleptFixture = after.tabs.find((tab) => tab.url === result.sleeping[0].url);
    assert(sleptFixture?.discarded === true, 'the freshly woken tab should be asleep now');
    assert(afterById.get(popupTab.id)?.discarded === false, 'the current tab must stay awake');
    const extensionTabs = after.tabs.filter((tab) => tab.url.startsWith('chrome-extension://'));
    assert(extensionTabs.length >= 2, 'popup and options pages are open');
    assert(extensionTabs.every((tab) => !tab.discarded), 'extension pages cannot be slept');
    assert(after.sleepable === 0, 'nothing else was left to sleep');

    // ---- protected tabs: explain them, then force on an explicit press ----
    const pinnedUrl = `http://127.0.0.1:${fixturePort}/c`;
    await browser.send('Target.createTarget', { url: pinnedUrl });
    const pinnedTab = await waitFor('the pinned fixture tab', async () => {
      const tabs = JSON.parse(
        await popup.evaluate('(async () => JSON.stringify(await chrome.tabs.query({})))()'),
      );
      return tabs.find((tab) => tab.url === pinnedUrl) ?? null;
    });
    await popup.evaluate(`chrome.tabs.update(${pinnedTab.id}, { pinned: true })`);
    await popup.evaluate(`chrome.tabs.update(${popupTab.id}, { active: true })`);
    await sleep(1800);

    const protectedLabel = await popup.evaluate(
      "document.getElementById('sleep-now').textContent",
    );
    const keptNote = await popup.evaluate("document.getElementById('kept-note').textContent");
    log(`only protected tabs left: button "${protectedLabel}" · note "${keptNote}"`);
    assert(/protected/i.test(protectedLabel), `expected a force offer, got "${protectedLabel}"`);
    assert(/pinned/i.test(keptNote), `expected the note to mention pinned, got "${keptNote}"`);

    const normalPress = JSON.parse(
      await popup.evaluate(
        "chrome.runtime.sendMessage({ type: 'tn:sleep-others' }).then(r => JSON.stringify(r.result))",
      ),
    );
    assert(normalPress.suspended === 0, 'a normal press has to respect the pin');
    assert(
      JSON.parse(
        await popup.evaluate(
          `(async () => JSON.stringify(await chrome.tabs.get(${pinnedTab.id})))()`,
        ),
      ).discarded === false,
      'the pinned tab must still be awake after a normal press',
    );

    await popup.evaluate("document.getElementById('sleep-now').click()");
    const forcedSleep = await waitFor(
      'the pinned tab to sleep after the forced press',
      async () => {
        const tabs = JSON.parse(
          await popup.evaluate('(async () => JSON.stringify(await chrome.tabs.query({})))()'),
        );
        const tab = tabs.find((item) => item.url === pinnedUrl);
        return tab?.discarded ? tab : null;
      },
      { timeoutMs: 25_000, intervalMs: 500 },
    );
    log(`the pinned tab (${forcedSleep.id}) slept after the forced press`);

    const problems = [...popup.problems, ...options.problems];
    assert(problems.length === 0, `page errors: ${problems.join(' | ')}`);

    popup.close();
    options.close();
    browser.close();
    log('PASS');
    return 0;
  } finally {
    server.close();
    cleanup();
    if (tempExtensionCopy) {
      setTimeout(() => {
        try {
          fs.rmSync(tempExtensionCopy, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }, 1500);
    }
  }
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((error) => {
    console.error('[smoke] FAIL:', error.message);
    process.exit(1);
  });
