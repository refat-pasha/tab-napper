/**
 * Tab Napper - shared settings + pure decision logic.
 *
 * Everything in here is side-effect free at import time (no `chrome` calls at
 * the top level) so it can be unit tested in plain Node.
 */

export const DEFAULTS = {
  enabled: true,
  idleMinutes: 15,
  skipPinned: true,
  skipAudible: true,
  skipDirtyForms: true,
  skipTabGroups: false,
  allowlist: '',
  showBadge: true,
};

export const PRESET_MINUTES = [1, 5, 10, 15, 30, 60, 120, 240, 720, 1440];

/** Labels that read naturally after a count, e.g. "3 pinned". */
export const KEPT_LABELS = {
  pinned: 'pinned',
  audible: 'playing audio',
  'dirty-form': 'with unsaved text',
  allowlisted: 'allowlisted',
  grouped: 'in a group',
  loading: 'still loading',
  backoff: 'refused to sleep',
  'auto-discard-off': 'asked to stay',
  'unsupported-url': 'Chrome pages',
  'not-idle': 'recently used',
};

/** Human labels for the reason codes returned by evaluateTab(). */
export const REASON_LABELS = {
  ok: 'ready',
  disabled: 'paused',
  active: 'in use',
  discarded: 'sleeping',
  pinned: 'pinned',
  audible: 'playing audio',
  loading: 'loading',
  'not-idle': 'recently used',
  'unsupported-url': 'protected page',
  'auto-discard-off': 'asked to stay',
  allowlisted: 'allowlisted',
  grouped: 'in a tab group',
  'dirty-form': 'unsaved input',
  backoff: 'sleep failed',
};

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

export function normalizeSettings(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const merged = { ...DEFAULTS, ...source };

  const minutes = Number(merged.idleMinutes);
  const idleMinutes = Number.isFinite(minutes)
    ? Math.min(1440, Math.max(1, Math.round(minutes)))
    : DEFAULTS.idleMinutes;

  return {
    enabled: merged.enabled !== false,
    idleMinutes,
    skipPinned: merged.skipPinned !== false,
    skipAudible: merged.skipAudible !== false,
    skipDirtyForms: merged.skipDirtyForms !== false,
    skipTabGroups: merged.skipTabGroups === true,
    allowlist: typeof merged.allowlist === 'string' ? merged.allowlist : '',
    showBadge: merged.showBadge !== false,
  };
}

export async function getSettings() {
  let stored = {};
  try {
    stored = (await chrome.storage.sync.get(null)) || {};
  } catch {
    stored = {};
  }
  return normalizeSettings(stored);
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await chrome.storage.sync.set(next);
  return next;
}

/* ------------------------------------------------------------------ */
/* Allowlist matching                                                  */
/* ------------------------------------------------------------------ */

/**
 * Turns the textarea contents into a clean list of patterns.
 * Accepts newline or comma separated entries, ignores `#` comments.
 */
export function parseAllowlist(text = '') {
  return String(text)
    .split(/\r?\n|,/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) =>
      line
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
        .replace(/^www\./, '')
        .replace(/\/+$/, ''),
    )
    .filter(Boolean);
}

/** Builds an anchored regex from a glob-ish pattern where `*` means "any run of chars". */
export function globToRegExp(pattern) {
  let out = '';
  for (const ch of pattern) {
    if (ch === '*') out += '.*';
    else if ('\\^$.|?+()[]{}'.includes(ch)) out += '\\' + ch;
    else out += ch;
  }
  return new RegExp('^' + out + '$');
}

/**
 * True when `url` should never be put to sleep because of `pattern`.
 *
 * Rules:
 *   "example.com"      -> example.com and any subdomain (docs.example.com)
 *   "*.example.com"    -> same as above (explicit subdomain wildcard)
 *   "example.com/admin"-> anything under that path (glob with *)
 *   "youtube.com/watch*" -> glob against host + path
 */
export function patternMatchesUrl(pattern, url) {
  if (!pattern || !url) return false;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;

  const host = target.hostname.toLowerCase().replace(/^www\./, '');
  const hostPath = (host + target.pathname).replace(/\/+$/, '') || host;
  const href = url.toLowerCase();
  const candidates = [host, hostPath, href];

  const wildcard = pattern.startsWith('*.');
  const bare = (wildcard ? pattern.slice(2) : pattern).replace(/^www\./, '');
  if (!bare) return false;

  const hasPath = bare.includes('/');
  const hasGlob = bare.includes('*');

  // Domain-style entry: match the host itself or any subdomain of it.
  if (!hasPath && (!hasGlob || wildcard)) {
    if (host === bare) return true;
    if (host.endsWith('.' + bare)) return true;
  }

  let re;
  try {
    re = globToRegExp(bare);
  } catch {
    return false;
  }
  return candidates.some((candidate) => re.test(candidate));
}

export function isAllowlisted(url, patterns = []) {
  return patterns.some((pattern) => patternMatchesUrl(pattern, url));
}

/* ------------------------------------------------------------------ */
/* Tab eligibility                                                    */
/* ------------------------------------------------------------------ */

export function isSuspensibleUrl(url) {
  if (!url) return false;
  return /^(https?|file):/i.test(url);
}

/**
 * Decides whether a tab may be put to sleep. Pure: everything needed is passed
 * in, which makes the rules easy to test and reason about.
 *
 * `ignoreIdle` skips only the waiting period: the same safety rules (active,
 * pinned, audio, drafts, allowlist...) still apply. It powers the popup's
 * "sleep all other tabs now" button, so pressing it does not mean "discard my
 * half-written message too".
 *
 * `ignoreProtections` additionally ignores the things the user opted out of
 * (pinned, audible, allowlisted, grouped, backing off). It backs the explicit
 * "sleep the protected tabs anyway" press. Drafts, the current tab and pages
 * Chrome refuses to discard are never ignored.
 *
 * @returns {{ok: boolean, reason: string, idleMs: number, thresholdMs: number}}
 */
export function evaluateTab({
  tab,
  settings,
  now = Date.now(),
  lastActiveMs,
  patterns = [],
  isDirty = false,
  backoffUntil = 0,
  ignoreIdle = false,
  ignoreProtections = false,
}) {
  const thresholdMs = Math.max(1, Number(settings?.idleMinutes) || DEFAULTS.idleMinutes) * 60_000;
  const since = Number.isFinite(lastActiveMs) ? lastActiveMs : now;
  const idleMs = Math.max(0, now - since);

  const verdict = (ok, reason) => ({ ok, reason, idleMs, thresholdMs });

  if (!settings || settings.enabled === false) return verdict(false, 'disabled');
  if (!tab || typeof tab !== 'object') return verdict(false, 'unsupported-url');
  if (tab.discarded) return verdict(false, 'discarded');
  if (tab.active) return verdict(false, 'active');
  if (!isSuspensibleUrl(tab.url || tab.pendingUrl)) return verdict(false, 'unsupported-url');
  if (tab.status === 'loading') return verdict(false, 'loading');
  if (tab.autoDiscardable === false) return verdict(false, 'auto-discard-off');
  if (!ignoreProtections) {
    if (settings.skipPinned !== false && tab.pinned) return verdict(false, 'pinned');
    if (settings.skipAudible !== false && tab.audible) return verdict(false, 'audible');
    if (settings.skipTabGroups === true && typeof tab.groupId === 'number' && tab.groupId !== -1) {
      return verdict(false, 'grouped');
    }
    if (isAllowlisted(tab.url, patterns)) {
      return verdict(false, 'allowlisted');
    }
  }
  // A tab Chrome just refused to unload waits out its backoff either way.
  if (backoffUntil && now < backoffUntil) return verdict(false, 'backoff');
  if (settings.skipDirtyForms !== false && isDirty) return verdict(false, 'dirty-form');
  if (!ignoreIdle && idleMs < thresholdMs) return verdict(false, 'not-idle');
  return verdict(true, 'ok');
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d ${restHours}h` : `${days}d`;
}

export function formatMinutes(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value)) return '--';
  if (value < 60) return `${value} min`;
  if (value % 60 === 0) {
    const hours = value / 60;
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  return `${Math.floor(value / 60)}h ${value % 60}m`;
}

/** Rough per-tab saving used when the system memory delta is unusable. */
export const AVERAGE_SLEEPING_TAB_BYTES = 50 * 1024 * 1024;

/**
 * What to show for "memory freed".
 *
 * Chrome has no per-tab memory API, so the worker measures the system's
 * available memory before and after a sweep. On real machines that number is
 * often flat (Windows keeps the pages in standby), which used to render as a
 * useless "0 MB". Fall back to a clearly labelled estimate.
 *
 * @returns {{text: string, estimated: boolean}}
 */
export function freedBytesLabel(stats, sleeping) {
  const measured = Number(stats?.freedBytes) || 0;
  if (measured > 1024 * 1024) return { text: formatBytes(measured), estimated: false };
  const count = Number(sleeping) || 0;
  if (count > 0) return { text: formatBytes(count * AVERAGE_SLEEPING_TAB_BYTES), estimated: true };
  return { text: formatBytes(0), estimated: false };
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 MB';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 || index <= 1 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[index]}`;
}
