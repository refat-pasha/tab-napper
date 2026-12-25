import { DEFAULTS, PRESET_MINUTES, formatBytes, formatMinutes } from './shared.js';

const ICON_MOON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.7 14.64A9 9 0 0 1 9.36 3.3 9 9 0 1 0 20.7 14.64Z"/></svg>';

const $ = (id) => document.getElementById(id);

const els = {
  logo: $('logo'),
  enabled: $('enabled'),
  preset: $('preset'),
  custom: $('custom'),
  timerSummary: $('timer-summary'),
  skipPinned: $('skipPinned'),
  skipAudible: $('skipAudible'),
  skipDirtyForms: $('skipDirtyForms'),
  skipTabGroups: $('skipTabGroups'),
  allowlist: $('allowlist'),
  showBadge: $('showBadge'),
  status: $('status'),
  sleepNow: $('sleep-now'),
  resetStats: $('reset-stats'),
  resetDefaults: $('reset-defaults'),
  saveState: $('save-state'),
};

const TEXT_DEBOUNCE_MS = 400;
let snapshot = null;
let saveStateTimer = null;
let allowlistTimer = null;

/* ------------------------------------------------------------------ */

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

function showSaved(text = 'Saved') {
  els.saveState.textContent = text;
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    els.saveState.textContent = 'Changes save automatically';
    saveStateTimer = null;
  }, 1800);
}

async function patchSettings(patch) {
  const response = await send({ type: 'tn:set-settings', patch });
  if (!response?.ok) {
    showSaved('Could not save — reload the extension');
    return null;
  }
  snapshot = { ...(snapshot || {}), settings: response.settings };
  renderTimer(response.settings);
  showSaved();
  return response.settings;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */

function renderPresetOptions(settings) {
  const values = [...PRESET_MINUTES];
  if (!values.includes(settings.idleMinutes)) values.push(settings.idleMinutes);
  values.sort((a, b) => a - b);

  const signature = values.join(',') + '|custom';
  if (els.preset.dataset.signature !== signature) {
    els.preset.replaceChildren();
    for (const value of values) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = formatMinutes(value);
      els.preset.append(option);
    }
    const custom = document.createElement('option');
    custom.value = 'custom';
    custom.textContent = 'Custom…';
    els.preset.append(custom);
    els.preset.dataset.signature = signature;
  }
}

function renderTimer(settings) {
  renderPresetOptions(settings);
  const isPreset = PRESET_MINUTES.includes(settings.idleMinutes);
  els.preset.value = isPreset ? String(settings.idleMinutes) : 'custom';
  els.custom.value = String(settings.idleMinutes);
  els.timerSummary.textContent = settings.enabled
    ? `A tab that has not been used for ${formatMinutes(settings.idleMinutes)} is unloaded. Clicking it reloads the page.`
    : 'Automatic sleeping is off — nothing will be unloaded.';
}

function renderSettings(settings) {
  els.enabled.setAttribute('aria-checked', String(settings.enabled));
  els.skipPinned.checked = settings.skipPinned;
  els.skipAudible.checked = settings.skipAudible;
  els.skipDirtyForms.checked = settings.skipDirtyForms;
  els.skipTabGroups.checked = settings.skipTabGroups;
  els.showBadge.checked = settings.showBadge;
  if (document.activeElement !== els.allowlist) {
    els.allowlist.value = settings.allowlist || '';
  }
  renderTimer(settings);
}

function renderStatus(snap) {
  if (!snap) return;
  const { rows, sleeping, total, stats } = snap;
  const ready = rows.filter((row) => row.ready).length;
  const freed = formatBytes(stats.freedBytes || 0);
  els.status.textContent =
    `${total} tabs open · ${sleeping} sleeping · ${ready} ready to sleep right now · ` +
    `about ${freed} released this session.`;
  els.sleepNow.disabled = ready === 0;
  els.sleepNow.textContent = ready
    ? `Sleep ${ready} inactive ${ready === 1 ? 'tab' : 'tabs'} now`
    : 'Nothing to sleep right now';
}

/* ------------------------------------------------------------------ */

async function load() {
  const response = await send({ type: 'tn:snapshot' });
  if (!response?.ok) {
    els.status.textContent = 'The Tab Napper background worker did not answer. Reload the extension.';
    return;
  }
  snapshot = response.snapshot;
  renderSettings(snapshot.settings);
  renderStatus(snapshot);
}

/* ------------------------------------------------------------------ */
/* Wiring                                                             */

els.logo.innerHTML = ICON_MOON;

els.enabled.addEventListener('click', async () => {
  const current = Boolean(snapshot?.settings?.enabled);
  await patchSettings({ enabled: !current });
  await load();
});

els.preset.addEventListener('change', async () => {
  if (els.preset.value === 'custom') {
    els.custom.focus();
    els.custom.select();
    return;
  }
  const minutes = Number(els.preset.value);
  if (!Number.isFinite(minutes)) return;
  await patchSettings({ idleMinutes: minutes });
  await load();
});

els.custom.addEventListener('change', async () => {
  const minutes = Math.min(1440, Math.max(1, Math.round(Number(els.custom.value) || DEFAULTS.idleMinutes)));
  els.custom.value = String(minutes);
  await patchSettings({ idleMinutes: minutes });
  await load();
});

for (const key of ['skipPinned', 'skipAudible', 'skipDirtyForms', 'skipTabGroups', 'showBadge']) {
  els[key].addEventListener('change', async () => {
    await patchSettings({ [key]: els[key].checked });
    await load();
  });
}

els.allowlist.addEventListener('input', () => {
  if (allowlistTimer) clearTimeout(allowlistTimer);
  allowlistTimer = setTimeout(async () => {
    allowlistTimer = null;
    await patchSettings({ allowlist: els.allowlist.value });
    await load();
  }, TEXT_DEBOUNCE_MS);
});

els.sleepNow.addEventListener('click', async () => {
  els.sleepNow.disabled = true;
  const response = await send({ type: 'tn:sleep-inactive' });
  const result = response?.result || {};
  await load();
  if (result.suspended > 0) {
    showSaved(`Slept ${result.suspended} ${result.suspended === 1 ? 'tab' : 'tabs'}`);
  } else {
    showSaved('No tab was ready to sleep');
  }
});

els.resetStats.addEventListener('click', async () => {
  await send({ type: 'tn:reset-stats' });
  await load();
  showSaved('Session stats cleared');
});

els.resetDefaults.addEventListener('click', async () => {
  const confirmed = window.confirm('Reset every Tab Napper setting to its default?');
  if (!confirmed) return;
  await patchSettings(DEFAULTS);
  await load();
  showSaved('Defaults restored');
});

// Status numbers go stale while the page sits open.
let refreshTimer = null;
const scheduleRefresh = () => {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    load();
  }, 700);
};

chrome.tabs.onRemoved.addListener(scheduleRefresh);
chrome.tabs.onCreated.addListener(scheduleRefresh);
chrome.tabs.onUpdated.addListener(scheduleRefresh);
window.addEventListener('focus', scheduleRefresh);

load();
