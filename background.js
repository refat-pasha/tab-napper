/**
 * Tab Napper - background service worker.
 *
 * How tab sleeping works here:
 *   chrome.tabs.discard(tabId) unloads the tab's renderer process. The tab keeps
 *   its place in the tab strip (title + favicon), memory drops to almost
 *   nothing, and Chrome reloads it automatically the moment you click it.
 *   No placeholder page, no lost history, no extension-owned tab.
 *
 * What this worker does:
 *   - remembers when each tab was last used (chrome.storage.session, so it
 *     survives service-worker restarts but resets with the browser session)
 *   - wakes up every minute (chrome.alarms) and discards tabs that have been
 *     idle for longer than the configured time, unless they are protected
 */

import {
  DEFAULTS,
  evaluateTab,
  formatDuration,
  getSettings,
  isSuspensibleUrl,
  parseAllowlist,
  saveSettings,
} from './shared.js';

const SWEEP_ALARM = 'tn-sweep';
const SESSION_KEYS = {
  meta: 'tn-meta',
  dirty: 'tn-dirty',
  backoff: 'tn-backoff',
  stats: 'tn-stats',
};

const MAX_BACKOFF_MINUTES = 240;
const BACKOFF_STEPS_MINUTES = [5, 15, 60, 240];

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function readSession(key, fallback) {
  try {
    const result = await chrome.storage.session.get(key);
    const value = result?.[key];
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

async function writeSession(key, value) {
  try {
    await chrome.storage.session.set({ [key]: value });
  } catch {
    /* storage can fail while the browser is shutting down - not fatal */
  }
}

/** A tiny write-through store backed by chrome.storage.session. */
function createStore(key, fallback) {
  let loading = null;
  let persistChain = Promise.resolve();

  return {
    async get() {
      const cached = sessionCache[key];
      if (cached !== undefined) return cached;
      if (!loading) {
        loading = readSession(key, typeof fallback === 'function' ? fallback() : fallback).then((value) => {
          if (sessionCache[key] === undefined) sessionCache[key] = value;
        });
      }
      await loading;
      return sessionCache[key];
    },
    async save() {
      const snapshot = JSON.parse(JSON.stringify(sessionCache[key] ?? {}));
      persistChain = persistChain.then(() => writeSession(key, snapshot)).catch(() => {});
      return persistChain;
    },
  };
}

const sessionCache = {};

// Note: Chrome hands a tab a new id when it discards it, so all per-tab
// bookkeeping here is best effort and swept later (see the pruning in sweep()).
const metaStore = createStore(SESSION_KEYS.meta, {});
const dirtyStore = createStore(SESSION_KEYS.dirty, {});
const backoffStore = createStore(SESSION_KEYS.backoff, {});
const statsStore = createStore(SESSION_KEYS.stats, () => ({
  freedBytes: 0,
  slept: 0,
  since: Date.now(),
}));

/* ------------------------------------------------------------------ */
/* Per-tab bookkeeping                                                 */
/* ------------------------------------------------------------------ */

async function touch(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const meta = await metaStore.get();
  meta[tabId] = { lastActive: Date.now() };
  await metaStore.save();
}

async function forget(tabId) {
  const changed = [];
  for (const store of [metaStore, dirtyStore, backoffStore]) {
    const map = await store.get();
    if (map && Object.prototype.hasOwnProperty.call(map, tabId)) {
      delete map[tabId];
      changed.push(store.save());
    }
  }
  await Promise.all(changed);
}

async function setDirty(tabId, dirty) {
  if (typeof tabId !== 'number') return;
  const map = await dirtyStore.get();
  const already = Boolean(map[tabId]);
  if (dirty && !already) {
    map[tabId] = Date.now();
    await dirtyStore.save();
  } else if (!dirty && already) {
    delete map[tabId];
    await dirtyStore.save();
  }
}

async function clearDirty(tabId) {
  const map = await dirtyStore.get();
  if (Object.prototype.hasOwnProperty.call(map, tabId)) {
    delete map[tabId];
    await dirtyStore.save();
  }
}

async function seedAllTabs() {
  const meta = await metaStore.get();
  const tabs = await chrome.tabs.query({});
  const now = Date.now();
  let changed = false;
  for (const tab of tabs) {
    if (typeof tab.id !== 'number') continue;
    if (!meta[tab.id]) {
      meta[tab.id] = { lastActive: now };
      changed = true;
    }
  }
  if (changed) await metaStore.save();
}

/* ------------------------------------------------------------------ */
/* Sleeping a tab                                                      */
/* ------------------------------------------------------------------ */

async function freeMemoryBytes() {
  try {
    const info = await chrome.system.memory.getInfo();
    return info.availableCapacity;
  } catch {
    return null;
  }
}

/**
 * Unloads one tab. Returns true only when the tab is really discarded
 * afterwards (Chrome can silently refuse, e.g. for pages with a beforeunload
 * handler), so the counters stay honest.
 */
async function discardOne(tab) {
  const tabId = tab.id;
  try {
    await chrome.tabs.discard(tabId);
  } catch {
    await markFailure(tabId);
    return false;
  }

  // Chrome flips `discarded` a moment after discard() resolves, so poll
  // briefly instead of calling a successful sleep a failure (which would also
  // park the tab in the backoff list).
  let after = await chrome.tabs.get(tabId).catch(() => null);
  for (let attempt = 0; attempt < 5 && after && !after.discarded; attempt += 1) {
    await delay(100);
    after = await chrome.tabs.get(tabId).catch(() => null);
  }

  if (after && !after.discarded) {
    await markFailure(tabId);
    return false;
  }

  await clearDirty(tabId);
  const backoff = await backoffStore.get();
  if (Object.prototype.hasOwnProperty.call(backoff, tabId)) {
    delete backoff[tabId];
    await backoffStore.save();
  }
  return true;
}

async function markFailure(tabId) {
  const backoff = await backoffStore.get();
  const attempts = (backoff[tabId]?.attempts || 0) + 1;
  const minutes = BACKOFF_STEPS_MINUTES[Math.min(attempts - 1, BACKOFF_STEPS_MINUTES.length - 1)];
  backoff[tabId] = {
    attempts,
    until: Date.now() + Math.min(minutes, MAX_BACKOFF_MINUTES) * 60_000,
  };
  await backoffStore.save();
}

/* ------------------------------------------------------------------ */
/* The sweep                                                           */
/* ------------------------------------------------------------------ */

let sweepRunning = false;

async function sweep({
  force = false,
  reason = 'alarm',
  ignoreIdle = false,
  ignoreProtections = false,
} = {}) {
  if (sweepRunning) return { suspended: 0, skipped: 'busy' };
  sweepRunning = true;

  try {
    const settings = await getSettings();
    const patterns = parseAllowlist(settings.allowlist);
    const tabs = await chrome.tabs.query({});
    const now = Date.now();
    const meta = await metaStore.get();

    // First sighting of a tab: start its idle clock now instead of guessing.
    let metaChanged = false;
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      if (!meta[tab.id]) {
        meta[tab.id] = { lastActive: now };
        metaChanged = true;
      }
    }

    // Drop bookkeeping for tabs that no longer exist.
    const alive = new Set(tabs.map((tab) => tab.id));
    for (const key of Object.keys(meta)) {
      if (!alive.has(Number(key))) {
        delete meta[key];
        metaChanged = true;
      }
    }
    if (metaChanged) await metaStore.save();

    if (!settings.enabled && !force) {
      await updateBadge(settings);
      return { suspended: 0, skipped: 'disabled' };
    }

    // An explicit request (popup button, keyboard shortcut, context menu) wins
    // over the pause, so evaluate against settings that are awake.
    const rules = force && !settings.enabled ? { ...settings, enabled: true } : settings;

    const dirtyMap = await dirtyStore.get();
    const backoffMap = await backoffStore.get();

    let staleEntries = false;
    for (const map of [dirtyMap, backoffMap]) {
      for (const key of Object.keys(map)) {
        if (!alive.has(Number(key))) {
          delete map[key];
          staleEntries = true;
        }
      }
    }
    if (staleEntries) await Promise.all([dirtyStore.save(), backoffStore.save()]);

    const queue = [];
    for (const tab of tabs) {
      const lastActiveMs = meta[tab.id]?.lastActive ?? now;

      // Cheap checks first; only ask the page itself when everything else passed.
      const verdict = evaluateTab({
        tab,
        settings: rules,
        now,
        lastActiveMs,
        patterns,
        isDirty: false,
        backoffUntil: backoffMap[tab.id]?.until || 0,
        ignoreIdle,
        ignoreProtections,
      });
      if (!verdict.ok) continue;

      if (settings.skipDirtyForms) {
        const stored = Boolean(dirtyMap[tab.id]);
        const probe = await probeDirty(tab.id);
        // A live content script is the source of truth in both directions:
        // it clears stale flags left behind by a service-worker restart.
        const effective = probe.answered ? probe.dirty : stored;
        if (probe.answered && probe.dirty !== stored) {
          await setDirty(tab.id, probe.dirty);
        }
        if (effective) continue;
      }

      queue.push(tab);
    }

    if (queue.length === 0) {
      await updateBadge(settings);
      return { suspended: 0, reason };
    }

    const before = await freeMemoryBytes();
    let suspended = 0;
    for (const tab of queue) {
      const ok = await discardOne(tab);
      if (ok) suspended += 1;
    }

    let freed = 0;
    if (suspended > 0 && before != null) {
      // Give the OS a moment to actually reclaim the renderer processes.
      await delay(1200);
      const after = await freeMemoryBytes();
      if (after != null && after > before) {
        freed = Math.min(after - before, 16 * 1024 ** 3);
      }
    }

    if (suspended > 0 || freed > 0) {
      const stats = await statsStore.get();
      stats.slept = (stats.slept || 0) + suspended;
      stats.freedBytes = (stats.freedBytes || 0) + freed;
      if (!stats.since) stats.since = Date.now();
      await statsStore.save();
    }

    await updateBadge(settings);
    return { suspended, freed, failed: queue.length - suspended };
  } catch (error) {
    console.warn('[Tab Napper] sweep failed', error);
    return { suspended: 0, error: String(error) };
  } finally {
    sweepRunning = false;
  }
}

async function probeDirty(tabId) {
  try {
    const response = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'tn:probe' }), 350);
    return { answered: true, dirty: Boolean(response?.dirty) };
  } catch {
    // No content script (protected page, PDF, tab from before install...).
    return { answered: false, dirty: false };
  }
}

async function sleepTab(tabId, { force = true } = {}) {
  if (typeof tabId !== 'number') return { ok: false, reason: 'invalid' };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, reason: 'missing' };
  if (tab.discarded) return { ok: false, reason: 'discarded' };
  if (tab.active) return { ok: false, reason: 'active' };
  if (!isSuspensibleUrl(tab.url)) return { ok: false, reason: 'unsupported-url' };
  if (!force && tab.status === 'loading') return { ok: false, reason: 'loading' };

  // Never throw away text the user typed but has not submitted.
  const probe = await probeDirty(tabId);
  if (probe.answered && probe.dirty) {
    await setDirty(tabId, true);
    return { ok: false, reason: 'dirty-form' };
  }

  const before = await freeMemoryBytes();
  const ok = await discardOne(tab);
  if (ok) {
    const stats = await statsStore.get();
    stats.slept = (stats.slept || 0) + 1;
    if (!stats.since) stats.since = Date.now();
    if (before != null) {
      await delay(900);
      const after = await freeMemoryBytes();
      if (after != null && after > before) {
        stats.freedBytes = (stats.freedBytes || 0) + Math.min(after - before, 16 * 1024 ** 3);
      }
    }
    await statsStore.save();
  }
  await updateBadge();
  return { ok, reason: ok ? 'ok' : 'failed' };
}

async function wakeTab(tabId) {
  try {
    await chrome.tabs.update(tabId, { active: true });
    await touch(tabId);
    await updateBadge();
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/* ------------------------------------------------------------------ */
/* Popup / options snapshot                                            */
/* ------------------------------------------------------------------ */

/** Reasons that must also block a deliberate single-tab sleep. */
const HARD_BLOCKERS = new Set([
  'active',
  'discarded',
  'unsupported-url',
  'auto-discard-off',
  'loading',
  'dirty-form',
  'backoff',
]);

async function buildSnapshot() {
  const settings = await getSettings();
  const patterns = parseAllowlist(settings.allowlist);
  const [tabs, meta, dirtyMap, backoffMap, stats] = await Promise.all([
    chrome.tabs.query({}),
    metaStore.get(),
    dirtyStore.get(),
    backoffStore.get(),
    statsStore.get(),
  ]);
  const now = Date.now();

  // What "sleep all other tabs" would act on right now: same rules, but the
  // waiting period is not required.
  const rows = tabs.map((tab) => {
    const lastActiveMs = meta[tab.id]?.lastActive ?? now;
    const verdict = evaluateTab({
      tab,
      settings,
      now,
      lastActiveMs,
      patterns,
      isDirty: Boolean(dirtyMap[tab.id]),
      backoffUntil: backoffMap[tab.id]?.until || 0,
    });
    const immediateVerdict = evaluateTab({
      tab,
      settings,
      now,
      lastActiveMs,
      patterns,
      isDirty: Boolean(dirtyMap[tab.id]),
      backoffUntil: backoffMap[tab.id]?.until || 0,
      ignoreIdle: true,
    });
    return {
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title || tab.url || 'Untitled tab',
      url: tab.url || '',
      favIconUrl: tab.favIconUrl || '',
      active: Boolean(tab.active),
      pinned: Boolean(tab.pinned),
      audible: Boolean(tab.audible),
      discarded: Boolean(tab.discarded),
      incognito: Boolean(tab.incognito),
      idleMs: verdict.idleMs,
      reason: verdict.reason,
      ready: verdict.ok,
      canSleepNow: immediateVerdict.ok,
      // Per-row "sleep this one now" is allowed even for pinned, audible and
      // allowlisted tabs: one explicit click on one row is an intentional
      // override. Only things Chrome would refuse, or where data could be
      // lost, stay locked.
      canManual: !HARD_BLOCKERS.has(verdict.reason),
      idleLabel: formatDuration(verdict.idleMs),
    };
  });

  const sleeping = rows.filter((row) => row.discarded).length;
  const sleepableNow = rows.filter((row) => row.canSleepNow).length;
  const forceableNow = rows.filter((row) => row.canManual).length;

  // Why the others are still awake, so the popup can say it out loud instead
  // of showing a button that looks broken.
  const keptCounts = new Map();
  for (const row of rows) {
    if (row.canSleepNow || row.discarded || row.reason === 'active') continue;
    if (row.reason === 'disabled') continue;
    keptCounts.set(row.reason, (keptCounts.get(row.reason) || 0) + 1);
  }
  const keptAwake = [...keptCounts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);
  return {
    settings,
    patterns,
    rows,
    total: rows.length,
    sleeping,
    sleepableNow,
    forceableNow,
    keptAwake,
    awake: rows.length - sleeping,
    now,
    stats: {
      freedBytes: stats.freedBytes || 0,
      slept: stats.slept || 0,
      since: stats.since || now,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Toolbar badge                                                       */
/* ------------------------------------------------------------------ */

let badgeTimer = null;

function scheduleBadgeUpdate() {
  if (badgeTimer) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    updateBadge().catch(() => {});
  }, 400);
}

async function updateBadge(settingsIn) {
  const settings = settingsIn || (await getSettings());
  const tabs = await chrome.tabs.query({});
  const sleeping = tabs.filter((tab) => tab.discarded).length;

  let text = '';
  if (settings.showBadge) {
    if (!settings.enabled) text = 'off';
    else if (sleeping > 0) text = String(sleeping);
  }

  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: settings.enabled ? '#4338ca' : '#64748b' });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
  } catch {
    /* ignore */
  }

  const title = settings.enabled
    ? `Tab Napper - ${sleeping} sleeping of ${tabs.length} tabs`
    : `Tab Napper - paused (${tabs.length} tabs open)`;
  try {
    await chrome.action.setTitle({ title });
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* Alarms, menus, install                                              */
/* ------------------------------------------------------------------ */

/**
 * Registers an event listener but never throws. Chrome ships and removes API
 * surfaces between versions (chrome.contextMenus.onShown is one example); a
 * single missing event must not take the whole worker down at startup.
 */
function on(event, handler) {
  try {
    event?.addListener(handler);
    return true;
  } catch {
    return false;
  }
}

async function ensureAlarm() {
  try {
    const existing = await chrome.alarms.get(SWEEP_ALARM);
    if (!existing) {
      await chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 1, delayInMinutes: 1 });
    }
  } catch {
    /* ignore */
  }
}

async function createMenus() {
  // Note: a context menu always targets the active tab of its window, and
  // Chrome refuses to discard that tab, so there is no "sleep this tab" entry.
  const items = [
    { id: 'tn-sleep-others', title: 'Sleep all other tabs' },
    { id: 'tn-never-site', title: 'Never sleep this site' },
  ];
  try {
    await chrome.contextMenus.removeAll();
    for (const item of items) {
      await chrome.contextMenus.create({
        id: item.id,
        title: item.title,
        contexts: ['page', 'frame', 'link', 'image', 'selection', 'video', 'audio'],
      });
    }
  } catch {
    /* ignore */
  }
}

async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (typeof tab.id !== 'number' || !isSuspensibleUrl(tab.url)) continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    } catch {
      /* protected page - fine */
    }
  }
}

on(chrome.runtime.onInstalled, (details) => {
  (async () => {
    await ensureAlarm();
    await createMenus();
    if (details.reason === 'install') {
      await saveSettings(DEFAULTS);
      await injectIntoOpenTabs();
    }
    await seedAllTabs();
    await updateBadge();
  })().catch(() => {});
});

on(chrome.runtime.onStartup, () => {
  (async () => {
    await ensureAlarm();
    await createMenus();
    await seedAllTabs();
    await updateBadge();
  })().catch(() => {});
});

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

on(chrome.alarms.onAlarm, (alarm) => {
  if (alarm.name !== SWEEP_ALARM) return;
  sweep({ reason: 'alarm' }).catch(() => {});
});

on(chrome.tabs.onActivated, ({ tabId }) => {
  (async () => {
    await touch(tabId);
    scheduleBadgeUpdate();
  })().catch(() => {});
});

on(chrome.tabs.onCreated, (tab) => {
  (async () => {
    if (typeof tab.id !== 'number') return;
    await touch(tab.id);
    scheduleBadgeUpdate();
  })().catch(() => {});
});

on(chrome.tabs.onUpdated, (tabId, changeInfo) => {
  (async () => {
    if (changeInfo.status === 'loading' || changeInfo.url) {
      await clearDirty(tabId);
    }
    if (changeInfo.status === 'complete' || changeInfo.url) {
      await touch(tabId);
    }
    scheduleBadgeUpdate();
  })().catch(() => {});
});

on(chrome.tabs.onRemoved, (tabId) => {
  forget(tabId)
    .then(() => scheduleBadgeUpdate())
    .catch(() => {});
});

on(chrome.windows.onFocusChanged, (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  (async () => {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (tab && typeof tab.id === 'number') await touch(tab.id);
  })().catch(() => {});
});

on(chrome.commands.onCommand, (command) => {
  if (command !== 'sleep-inactive-tabs') return;
  sweep({ force: true, reason: 'command' }).catch(() => {});
});

on(chrome.contextMenus.onClicked, (info, tab) => {
  (async () => {
    if (!tab) return;
    if (info.menuItemId === 'tn-sleep-others') {
      await sweep({ force: true, reason: 'menu' });
    } else if (info.menuItemId === 'tn-never-site') {
      if (!tab.url) return;
      let host = '';
      try {
        host = new URL(tab.url).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        return;
      }
      if (!host) return;
      const settings = await getSettings();
      const patterns = parseAllowlist(settings.allowlist);
      if (!patterns.includes(host)) {
        const nextText = [...patterns, host].join('\n');
        const next = await saveSettings({ allowlist: nextText });
        await updateBadge(next);
      }
    }
  })().catch(() => {});
});

on(chrome.runtime.onMessage, (message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;

  switch (message.type) {
    case 'tn:dirty': {
      const tabId = sender?.tab?.id;
      if (typeof tabId === 'number') {
        setDirty(tabId, Boolean(message.dirty)).catch(() => {});
      }
      return undefined;
    }
    case 'tn:snapshot': {
      buildSnapshot()
        .then((snapshot) => sendResponse({ ok: true, snapshot }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }
    case 'tn:sleep-others': {
      sweep({
        force: true,
        ignoreIdle: true,
        ignoreProtections: message.ignoreProtections === true,
        reason: message.ignoreProtections === true ? 'manual-forced' : 'manual-all',
      })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }
    case 'tn:sleep-inactive': {
      sweep({ force: true, reason: 'manual' })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }
    case 'tn:sleep-tab': {
      sleepTab(message.tabId)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }
    case 'tn:wake-tab': {
      wakeTab(message.tabId)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }
    case 'tn:set-settings': {
      saveSettings(message.patch || {})
        .then(async (settings) => {
          await updateBadge(settings);
          sendResponse({ ok: true, settings });
        })
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }
    case 'tn:reset-stats': {
      (async () => {
        const stats = await statsStore.get();
        stats.freedBytes = 0;
        stats.slept = 0;
        stats.since = Date.now();
        await statsStore.save();
        sendResponse({ ok: true });
      })().catch(() => sendResponse({ ok: false }));
      return true;
    }
    default:
      return undefined;
  }
});

// Keep the recurring alarm in place even after an update or a crash.
ensureAlarm().catch(() => {});
