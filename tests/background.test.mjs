import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import { createChromeMock, makeTab } from './mock-chrome.mjs';

const MINUTE = 60_000;
const now = Date.now();

const chromeMock = createChromeMock();
globalThis.chrome = chromeMock;

const idleMeta = (minutesAgo) => ({ lastActive: now - minutesAgo * MINUTE });

const tabs = [
  makeTab({ id: 1, title: 'News', url: 'https://news.site/', active: true }),
  makeTab({ id: 2, title: 'Mail', url: 'https://mail.google.com/', pinned: true }),
  makeTab({ id: 3, title: 'Music', url: 'https://music.site/', audible: true }),
  makeTab({ id: 4, title: 'Draft', url: 'https://docs.site/' }),
  makeTab({ id: 5, title: 'Blog', url: 'https://blog.site/' }),
  makeTab({ id: 6, title: 'Fresh', url: 'https://fresh.site/' }),
  makeTab({ id: 7, title: 'Settings', url: 'chrome://settings/' }),
  makeTab({ id: 8, title: 'Bank', url: 'https://bank.example/accounts' }),
  makeTab({ id: 9, title: 'Weird', url: 'https://weird.site/', autoDiscardable: false }),
  makeTab({ id: 10, title: 'Loading', url: 'https://loading.site/', status: 'loading' }),
  makeTab({ id: 11, title: 'Backoff', url: 'https://backoff.site/' }),
  makeTab({ id: 12, title: 'Asleep', url: 'https://sleep.site/', discarded: true }),
  makeTab({ id: 13, title: 'Refuser', url: 'https://refuse.site/' }),
  makeTab({ id: 20, title: 'Half-written mail', url: 'https://write.site/' }),
  makeTab({ id: 21, title: 'Never seen before', url: 'https://new.site/' }),
  makeTab({ id: 22, title: 'Old tab in window 2', url: 'https://old.site/', windowId: 2, active: true }),
];

chromeMock.state.discardDelayMs = 60; // like Chrome: the flag lands a tick later
chromeMock.state.tabs.push(...tabs);
chromeMock.state.sync.allowlist = 'bank.example';

chromeMock.state.session['tn-meta'] = {
  1: idleMeta(120),
  2: idleMeta(120),
  3: idleMeta(120),
  4: idleMeta(20),
  5: idleMeta(30),
  6: idleMeta(2),
  7: idleMeta(120),
  8: idleMeta(180),
  9: idleMeta(120),
  10: idleMeta(120),
  11: idleMeta(120),
  12: idleMeta(120),
  13: idleMeta(60),
  20: idleMeta(40),
  22: idleMeta(90),
  // 21 is deliberately missing: the worker has never seen that tab before.
};

chromeMock.state.session['tn-backoff'] = { 11: { attempts: 1, until: now + 60 * MINUTE } };
chromeMock.state.dirtyTabs.add(4);
chromeMock.state.dirtyTabs.add(20);
chromeMock.state.refuseDiscard.add(13);

let listener;

function callBackground(message, sender = { tab: { id: 999 } }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('background did not answer')), 20_000);
    listener(message, sender, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

/** For messages the worker handles without answering (content-script reports). */
function fireBackground(message, sender = { tab: { id: 999 } }) {
  listener(message, sender, () => {});
}

const stored = (key) => chromeMock.state.session[key];

describe('background worker', () => {
  before(async () => {
    await import('../background.js');
    await new Promise((resolve) => setTimeout(resolve, 30));
    listener = chromeMock.state.listeners.runtime?.onMessage?.[0];
    assert.ok(listener, 'background registered a message listener');
  });

  it('creates its recurring alarm', () => {
    assert.ok(chromeMock.state.alarms.has('tn-sweep'));
    const alarm = chromeMock.state.alarms.get('tn-sweep');
    assert.equal(alarm.periodInMinutes, 1);
  });

  it('sleeps exactly the tabs that qualify', async () => {
    const response = await callBackground({ type: 'tn:sleep-inactive' });

    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.result.suspended, 1);
    assert.deepEqual(chromeMock.state.discarded, [5], 'only the plain idle tab was discarded');
    assert.equal(response.result.failed, 1, 'the refusing tab counted as a failure');
  });

  it('records honest stats and shows them on the badge', () => {
    assert.equal(stored('tn-stats').slept, 1);
    assert.ok(stored('tn-stats').since > 0);
    // tab 12 was already asleep before the sweep, so the badge counts it too
    const sleeping = chromeMock.state.tabs.filter((tab) => tab.discarded).length;
    assert.equal(chromeMock.state.badgeText, String(sleeping));
  });

  it('backs off after Chrome refuses to discard a tab', () => {
    const entry = stored('tn-backoff')[13];
    assert.ok(entry, 'a backoff entry was written for tab 13');
    assert.equal(entry.attempts, 1);
    assert.ok(entry.until > Date.now());
  });

  it('never sleeps protected tabs', () => {
    const discarded = chromeMock.state.discarded;
    for (const id of [1, 2, 3, 7, 8, 9, 10, 11, 12, 20, 22]) {
      assert.ok(!discarded.includes(id), `tab ${id} should have been left alone`);
    }
  });

  it('starts the idle clock for a tab it has never seen instead of sleeping it', () => {
    const meta = stored('tn-meta');
    assert.ok(meta[21], 'tab 21 got an entry');
    assert.ok(meta[21].lastActive > now - MINUTE, 'the clock started now');
    assert.ok(!chromeMock.state.discarded.includes(21));
  });

  it('sleeps dirty tabs only when the unsaved-input guard is off', async () => {
    await callBackground({ type: 'tn:set-settings', patch: { skipDirtyForms: false } });
    const response = await callBackground({ type: 'tn:sleep-inactive' });

    assert.equal(response.result.suspended, 2);
    assert.deepEqual(chromeMock.state.discarded, [5, 4, 20]);
    const sleeping = chromeMock.state.tabs.filter((tab) => tab.discarded).length;
    assert.equal(chromeMock.state.badgeText, String(sleeping));
  });

  it('does not retry a tab that is backing off', async () => {
    const response = await callBackground({ type: 'tn:sleep-inactive' });
    assert.equal(response.result.suspended, 0);
  });

  it('pauses on its own but still honours an explicit request', async () => {
    await callBackground({ type: 'tn:set-settings', patch: { enabled: false } });
    assert.equal(chromeMock.state.badgeText, 'off');

    // the old tab in window 2 becomes inactive, so it is now a candidate
    chromeMock.state.tabs.find((tab) => tab.id === 22).active = false;

    await chromeMock.emit('alarms', 'onAlarm', { name: 'tn-sweep' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(!chromeMock.state.discarded.includes(22), 'an alarm sweep must respect the pause');

    const response = await callBackground({ type: 'tn:sleep-inactive' });
    assert.equal(response.result.suspended, 1);
    assert.ok(chromeMock.state.discarded.includes(22));
  });

  it('reports per-tab reasons for the popup', async () => {
    await callBackground({ type: 'tn:set-settings', patch: { enabled: true } });
    const response = await callBackground({ type: 'tn:snapshot' });
    assert.equal(response.ok, true);

    const byId = new Map(response.snapshot.rows.map((row) => [row.id, row]));
    assert.equal(byId.get(1).reason, 'active');
    assert.equal(byId.get(2).reason, 'pinned');
    assert.equal(byId.get(3).reason, 'audible');
    assert.equal(byId.get(7).reason, 'unsupported-url');
    assert.equal(byId.get(8).reason, 'allowlisted');
    assert.equal(byId.get(9).reason, 'auto-discard-off');
    assert.equal(byId.get(10).reason, 'loading');
    assert.equal(byId.get(11).reason, 'backoff');
    assert.equal(byId.get(12).reason, 'discarded');
    // the bulk button follows the rules, the per-row button is an override
    assert.equal(byId.get(2).canSleepNow, false, 'a pinned tab is skipped by the bulk action');
    assert.equal(byId.get(2).canManual, true, 'but its row can still sleep it on request');
    assert.equal(byId.get(3).canManual, true, 'same for a tab playing audio');
    assert.equal(byId.get(1).canManual, false, 'the current tab is never offered');
    assert.equal(byId.get(9).canManual, false, 'Chrome would refuse this one');
    assert.equal(byId.get(10).canManual, false, 'a loading tab is not offered');
    assert.equal(response.snapshot.total, chromeMock.state.tabs.length);
    assert.equal(
      response.snapshot.sleeping,
      chromeMock.state.tabs.filter((tab) => tab.discarded).length,
    );
    assert.equal(response.snapshot.settings.idleMinutes, 15);
  });

  it('resets a tab clock when it is activated', async () => {
    const beforeValue = stored('tn-meta')[6].lastActive;
    chromeMock.state.tabs.find((tab) => tab.id === 6).active = true;
    await chromeMock.emit('tabs', 'onActivated', { tabId: 6, windowId: 1 });
    assert.ok(stored('tn-meta')[6].lastActive > beforeValue);
  });

  it('records unsaved input reported by a page', async () => {
    fireBackground({ type: 'tn:dirty', dirty: true }, { tab: { id: 30 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(stored('tn-dirty')[30], 'dirty flag stored');

    fireBackground({ type: 'tn:dirty', dirty: false }, { tab: { id: 30 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(stored('tn-dirty')[30], undefined);
  });

  it('forgets bookkeeping when a tab closes', async () => {
    chromeMock.state.tabs.push(makeTab({ id: 40, title: 'Closing', url: 'https://closing.site/' }));
    await chromeMock.emit('tabs', 'onCreated', makeTab({ id: 40 }));
    assert.ok(stored('tn-meta')[40]);

    chromeMock.state.tabs = chromeMock.state.tabs.filter((tab) => tab.id !== 40);
    await chromeMock.emit('tabs', 'onRemoved', 40, { windowId: 1, isWindowClosing: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(stored('tn-meta')[40], undefined);
  });

  it('sleeps every other tab on demand, without waiting for the timer', async () => {
    // Fresh tabs, used seconds ago: the timer alone would never touch them.
    chromeMock.state.tabs.push(
      makeTab({ id: 60, title: 'Fresh A', url: 'https://fresh-a.site/' }),
      makeTab({ id: 61, title: 'Fresh B', url: 'https://fresh-b.site/' }),
    );
    const meta = stored('tn-meta');
    meta[60] = { lastActive: Date.now() - 5_000 };
    meta[61] = { lastActive: Date.now() - 5_000 };

    const before = await callBackground({ type: 'tn:snapshot' });
    const expected = before.snapshot.sleepableNow;
    assert.ok(expected >= 2, `expected at least the two fresh tabs, got ${expected}`);
    for (const id of [60, 61]) {
      assert.equal(before.snapshot.rows.find((row) => row.id === id).canSleepNow, true);
    }

    const response = await callBackground({ type: 'tn:sleep-others' });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.result.suspended, expected);
    assert.ok(chromeMock.state.discarded.includes(60));
    assert.ok(chromeMock.state.discarded.includes(61));

    // the current tab and every protected tab stayed awake
    const discarded = chromeMock.state.discarded;
    for (const id of [1, 2, 3, 8, 9, 10]) {
      assert.ok(!discarded.includes(id), `tab ${id} should still be awake`);
    }

    const after = await callBackground({ type: 'tn:snapshot' });
    assert.equal(after.snapshot.sleepableNow, 0, 'nothing else was left to sleep');
  });

  it('says why tabs are kept awake and offers to force them', async () => {
    const normal = await callBackground({ type: 'tn:sleep-others' });
    assert.equal(normal.result.suspended, 0, 'nothing unprotected is left awake');

    const before = await callBackground({ type: 'tn:snapshot' });
    assert.ok(before.snapshot.forceableNow >= 3, 'pinned, audible and allowlisted tabs can be forced');
    assert.ok(
      before.snapshot.keptAwake.some((entry) => entry.reason === 'pinned' && entry.count >= 1),
      'the popup is told about pinned tabs',
    );
    assert.ok(before.snapshot.keptAwake.some((entry) => entry.reason === 'allowlisted'));
    assert.equal(before.snapshot.rows.find((row) => row.id === 2).canManual, true);

    const forced = await callBackground({ type: 'tn:sleep-others', ignoreProtections: true });
    assert.equal(forced.result.suspended, before.snapshot.forceableNow);
    for (const id of [2, 3, 8]) {
      assert.ok(chromeMock.state.discarded.includes(id), `tab ${id} should have been forced to sleep`);
    }

    // drafts and pages Chrome will not unload are still untouched
    assert.ok(!chromeMock.state.discarded.includes(9), 'auto-discardable:false is never forced');
    assert.ok(!chromeMock.state.discarded.includes(10), 'a loading tab is never forced');

    const after = await callBackground({ type: 'tn:snapshot' });
    assert.equal(after.snapshot.forceableNow, 0, 'nothing forceable is left');
  });

  it('counts a sleeping tab once, even across repeated sweeps', async () => {
    const sleepsBefore = stored('tn-stats').slept;
    await callBackground({ type: 'tn:sleep-inactive' });
    assert.equal(stored('tn-stats').slept, sleepsBefore);
  });
});
