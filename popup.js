import {
  KEPT_LABELS,
  PRESET_MINUTES,
  REASON_LABELS,
  formatBytes,
  formatMinutes,
  freedBytesLabel,
} from './shared.js';

const ICONS = {
  moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.7 14.64A9 9 0 0 1 9.36 3.3 9 9 0 1 0 20.7 14.64Z"/></svg>',
  wake: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5V1L7 6l5 5V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7Z"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 9V7a5 5 0 0 0-10 0v2H5v12h14V9h-2Zm-8-2a3 3 0 0 1 6 0v2H9V7Z"/></svg>',
};

const $ = (id) => document.getElementById(id);
const els = {
  logo: $('logo'),
  status: $('status-line'),
  power: $('power'),
  sleeping: $('stat-sleeping'),
  total: $('stat-total'),
  freed: $('stat-freed'),
  keptNote: $('kept-note'),
  sleepNow: $('sleep-now'),
  timeout: $('timeout'),
  toast: $('toast'),
  list: $('list'),
  options: $('options'),
  hint: $('hint'),
};

let snapshot = null;
let toastTimer = null;
let refreshTimer = null;
let busy = false;

/* ------------------------------------------------------------------ */

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

function toast(text) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
    toastTimer = null;
  }, 3200);
}

function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refresh();
  }, 500);
}

function icon(name) {
  const span = document.createElement('span');
  span.innerHTML = ICONS[name] || '';
  const svg = span.firstElementChild;
  return svg instanceof SVGElement ? svg : document.createTextNode('');
}

function faviconEl(row) {
  if (row.favIconUrl && /^(https?:|data:)/.test(row.favIconUrl)) {
    const img = document.createElement('img');
    img.className = 'fav';
    img.src = row.favIconUrl;
    img.alt = '';
    img.addEventListener('error', () => img.replaceWith(fallbackFavicon(row)));
    return img;
  }
  return fallbackFavicon(row);
}

function fallbackFavicon(row) {
  const div = document.createElement('div');
  div.className = 'fav-fallback';
  let letter = (row.title || '').trim().charAt(0);
  if (!letter || /^[a-z0-9]$/i.test(letter) === false) letter = '•';
  div.textContent = letter;
  return div;
}

function subText(row) {
  const parts = [];
  if (row.active) {
    parts.push('in use');
    return parts.join(' · ');
  }
  if (row.discarded) parts.push('sleeping');
  else if (row.canSleepNow) parts.push('can sleep now');
  else parts.push(REASON_LABELS[row.reason] || row.reason);
  parts.push(`idle ${row.idleLabel}`);
  return parts.join(' · ');
}

/* ------------------------------------------------------------------ */
/* Actions                                                            */
/* ------------------------------------------------------------------ */

async function activateTab(row) {
  try {
    await chrome.tabs.update(row.id, { active: true });
    if (typeof row.windowId === 'number') {
      await chrome.windows.update(row.windowId, { focused: true }).catch(() => {});
    }
  } catch {
    await send({ type: 'tn:wake-tab', tabId: row.id });
  }
  window.close();
}

async function sleepOne(row) {
  if (busy) return;
  busy = true;
  try {
    const response = await send({ type: 'tn:sleep-tab', tabId: row.id });
    const result = response?.result || {};
    if (result.ok) {
      toast('Tab put to sleep. Click it to reload.');
    } else if (result.reason === 'dirty-form') {
      toast('That tab has text you have not submitted — leaving it awake.');
    } else if (result.reason === 'active') {
      toast('The tab you are on cannot sleep. Switch away and it will.');
    } else {
      toast('Chrome kept that tab loaded, so it stayed awake.');
    }
    await refresh();
  } finally {
    busy = false;
  }
}

async function sleepAllOthers() {
  if (busy) return;
  const sleepable = snapshot?.sleepableNow || 0;
  const forceable = snapshot?.forceableNow || 0;
  const forced = sleepable === 0 && forceable > 0;

  busy = true;
  els.sleepNow.classList.add('busy');
  els.sleepNow.disabled = true;
  try {
    const response = await send({ type: 'tn:sleep-others', ignoreProtections: forced });
    const result = response?.result || {};
    if (result.suspended > 0) {
      const freed = result.freed ? ` · freed about ${formatBytes(result.freed)}` : '';
      const verb = forced ? 'Forced' : 'Slept';
      toast(`${verb} ${result.suspended} ${result.suspended === 1 ? 'tab' : 'tabs'}${freed}.`);
    } else if (result.skipped === 'busy') {
      toast('Already tidying up — give it a second.');
    } else if (forced) {
      toast('Chrome would not unload those tabs.');
    } else {
      toast('Every other tab is already asleep or protected.');
    }
    await refresh();
  } finally {
    busy = false;
    els.sleepNow.classList.remove('busy');
    if (snapshot) render();
  }
}

async function setEnabled(enabled) {
  const response = await send({ type: 'tn:set-settings', patch: { enabled } });
  if (!response?.ok) {
    toast('Could not save that setting.');
    return;
  }
  toast(enabled ? 'Automatic sleeping is on.' : 'Paused — tabs will stay awake.');
  await refresh();
}

async function setTimeoutMinutes(minutes) {
  const response = await send({ type: 'tn:set-settings', patch: { idleMinutes: minutes } });
  if (!response?.ok) {
    toast('Could not save that setting.');
    return;
  }
  toast(`Tabs will sleep after ${formatMinutes(minutes)} of no use.`);
  await refresh();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */

function buildRow(row) {
  const element = document.createElement('div');
  element.className = 'row' + (row.discarded ? ' sleeping' : '');
  element.tabIndex = 0;
  element.setAttribute('role', 'button');
  element.title = row.url || row.title;
  element.setAttribute('aria-label', `${row.title}. ${subText(row)}`);

  element.append(faviconEl(row));

  const main = document.createElement('div');
  main.className = 'row-main';
  const title = document.createElement('div');
  title.className = 'row-title';
  title.textContent = row.title;
  const sub = document.createElement('div');
  sub.className = 'row-sub';
  sub.textContent = subText(row);
  main.append(title, sub);
  element.append(main);

  if (row.canManual) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-action';
    button.title = 'Sleep this tab now';
    button.setAttribute('aria-label', `Sleep ${row.title}`);
    button.append(icon('moon'));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      sleepOne(row);
    });
    element.append(button);
  } else if (row.discarded) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-action';
    button.title = 'Reload this tab now';
    button.setAttribute('aria-label', `Reload ${row.title}`);
    button.append(icon('wake'));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      activateTab(row);
    });
    element.append(button);
  } else if (!row.active) {
    const mark = document.createElement('div');
    mark.className = 'row-action static';
    mark.title = REASON_LABELS[row.reason] || row.reason;
    mark.append(icon('lock'));
    element.append(mark);
  }

  element.addEventListener('click', () => activateTab(row));
  element.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activateTab(row);
    }
  });

  return element;
}

function buildSection(title, rows) {
  const fragment = document.createDocumentFragment();
  if (rows.length === 0) return fragment;

  const head = document.createElement('div');
  head.className = 'section-head';
  const label = document.createElement('span');
  label.textContent = title;
  const count = document.createElement('span');
  count.className = 'count';
  count.textContent = String(rows.length);
  head.append(label, count);
  fragment.append(head);

  for (const row of rows) fragment.append(buildRow(row));
  return fragment;
}

function render() {
  if (!snapshot) return;
  const { settings, rows, sleeping, total, stats } = snapshot;

  els.power.setAttribute('aria-checked', String(settings.enabled));
  els.status.textContent = settings.enabled
    ? `Auto-sleep after ${formatMinutes(settings.idleMinutes)}`
    : 'Paused — nothing sleeps';

  els.sleeping.textContent = String(sleeping);
  els.total.textContent = String(total);
  const freed = freedBytesLabel(stats, sleeping);
  // Mark an estimated figure as such instead of passing it off as measured.
  els.freed.textContent = `${freed.estimated ? '≈ ' : ''}${freed.text} freed`;
  els.freed.title = freed.estimated
    ? 'Estimated at about 50 MB per sleeping tab: Chrome has no per-tab memory API and the measured figure was too small to trust.'
    : 'Measured change in system memory since these tabs went to sleep.';

  const sleepable = rows.filter((row) => row.canSleepNow).sort((a, b) => b.idleMs - a.idleMs);
  const asleep = rows.filter((row) => row.discarded).sort((a, b) => b.idleMs - a.idleMs);
  const kept = rows
    .filter((row) => !row.canSleepNow && !row.discarded)
    .sort((a, b) => Number(b.active) - Number(a.active) || b.idleMs - a.idleMs);

  const forceable = Number(snapshot.forceableNow) || 0;
  if (!settings.enabled) {
    els.sleepNow.textContent = 'Paused — nothing will sleep';
    els.sleepNow.disabled = true;
  } else if (sleepable.length > 0) {
    els.sleepNow.textContent = `Sleep all other tabs (${sleepable.length})`;
    els.sleepNow.disabled = false;
  } else if (forceable > 0) {
    // Everything left is pinned, playing audio or allowlisted. Do not leave a
    // dead button: offer the explicit override.
    els.sleepNow.textContent = `Sleep ${forceable} protected ${forceable === 1 ? 'tab' : 'tabs'} anyway`;
    els.sleepNow.disabled = false;
  } else {
    els.sleepNow.textContent = 'Nothing more to sleep';
    els.sleepNow.disabled = true;
  }

  const keptParts = (snapshot.keptAwake || []).map(
    (entry) => `${entry.count} ${KEPT_LABELS[entry.reason] || entry.reason}`,
  );
  els.keptNote.hidden = keptParts.length === 0 || sleepable.length > 0;
  els.keptNote.textContent = keptParts.length ? `Kept awake: ${keptParts.join(' · ')}` : '';

  // timeout options
  const minutes = settings.idleMinutes;
  const options = [...new Set([...PRESET_MINUTES, minutes])].sort((a, b) => a - b);
  const signature = options.join(',');
  if (els.timeout.dataset.signature !== signature) {
    els.timeout.replaceChildren();
    for (const value of options) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = formatMinutes(value);
      els.timeout.append(option);
    }
    els.timeout.dataset.signature = signature;
  }
  els.timeout.value = String(minutes);

  els.hint.textContent = sleeping > 0 ? 'Sleeping tabs reload when you click them' : 'No tab is asleep right now';

  els.list.replaceChildren();
  if (rows.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No tabs open.';
    els.list.append(empty);
    return;
  }
  els.list.append(buildSection('Can sleep now', sleepable));
  els.list.append(buildSection('Sleeping', asleep));
  els.list.append(buildSection('Kept awake', kept));
}

async function refresh() {
  const response = await send({ type: 'tn:snapshot' });
  if (!response?.ok) {
    els.status.textContent = 'Tab Napper worker is not responding';
    toast('Reload the extension from chrome://extensions and try again.');
    return;
  }
  snapshot = response.snapshot;
  render();
}

/* ------------------------------------------------------------------ */
/* Wiring                                                             */

els.logo.append(icon('moon'));
els.sleepNow.addEventListener('click', sleepAllOthers);
els.power.addEventListener('click', () => {
  if (!snapshot) return;
  setEnabled(!snapshot.settings.enabled);
});
els.timeout.addEventListener('change', () => {
  const minutes = Number(els.timeout.value);
  if (Number.isFinite(minutes)) setTimeoutMinutes(minutes);
});
els.options.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

// Keep the list honest while the popup is open (tabs closing, Chrome's own
// memory saver kicking in, page loads completing...).
chrome.tabs.onRemoved.addListener(scheduleRefresh);
chrome.tabs.onCreated.addListener(scheduleRefresh);
chrome.tabs.onUpdated.addListener(scheduleRefresh);

refresh();
