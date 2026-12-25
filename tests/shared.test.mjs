import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULTS,
  evaluateTab,
  freedBytesLabel,
  formatBytes,
  formatDuration,
  formatMinutes,
  globToRegExp,
  isAllowlisted,
  normalizeSettings,
  parseAllowlist,
  patternMatchesUrl,
} from '../shared.js';

const baseTab = {
  id: 1,
  url: 'https://example.com/article',
  status: 'complete',
  active: false,
  pinned: false,
  audible: false,
  discarded: false,
  autoDiscardable: true,
  groupId: -1,
};

const settings = normalizeSettings({});

const evaluate = (overrides = {}, context = {}) =>
  evaluateTab({
    tab: { ...baseTab, ...overrides.tab },
    settings: overrides.settings || settings,
    now: 1_000_000_000,
    lastActiveMs: 1_000_000_000 - 20 * 60_000, // 20 minutes idle
    patterns: overrides.patterns || [],
    isDirty: overrides.isDirty ?? false,
    backoffUntil: overrides.backoffUntil ?? 0,
    ...context,
  });

describe('normalizeSettings', () => {
  it('falls back to defaults', () => {
    assert.deepEqual(normalizeSettings({}), DEFAULTS);
  });

  it('clamps the idle time to 1..1440 minutes', () => {
    assert.equal(normalizeSettings({ idleMinutes: 0 }).idleMinutes, 1);
    assert.equal(normalizeSettings({ idleMinutes: -30 }).idleMinutes, 1);
    assert.equal(normalizeSettings({ idleMinutes: 5000 }).idleMinutes, 1440);
    assert.equal(normalizeSettings({ idleMinutes: 7.6 }).idleMinutes, 8);
  });

  it('repairs unusable values', () => {
    assert.equal(normalizeSettings({ idleMinutes: 'soon' }).idleMinutes, DEFAULTS.idleMinutes);
    assert.equal(normalizeSettings({ allowlist: 42 }).allowlist, '');
    assert.equal(normalizeSettings({ skipPinned: 'no' }).skipPinned, true);
    assert.equal(normalizeSettings({ skipTabGroups: 'yes' }).skipTabGroups, false);
  });
});

describe('parseAllowlist', () => {
  it('cleans schemes, www and comments', () => {
    const text = `
      # internal tools
      https://mail.google.com
      www.mybank.com
      *.example.org,
        youtube.com/watch*
    `;
    assert.deepEqual(parseAllowlist(text), [
      'mail.google.com',
      'mybank.com',
      '*.example.org',
      'youtube.com/watch*',
    ]);
  });

  it('survives empty or odd input', () => {
    assert.deepEqual(parseAllowlist(''), []);
    assert.deepEqual(parseAllowlist(undefined), []);
    assert.deepEqual(parseAllowlist('\n\n , \n'), []);
  });
});

describe('patternMatchesUrl', () => {
  it('matches a domain and its subdomains', () => {
    assert.equal(patternMatchesUrl('example.com', 'https://example.com/a'), true);
    assert.equal(patternMatchesUrl('example.com', 'https://docs.example.com/a'), true);
    assert.equal(patternMatchesUrl('example.com', 'http://www.example.com/'), true);
  });

  it('does not match lookalike hosts', () => {
    assert.equal(patternMatchesUrl('example.com', 'https://notexample.com/'), false);
    assert.equal(patternMatchesUrl('example.com', 'https://example.com.evil.net/'), false);
  });

  it('supports explicit subdomain wildcards', () => {
    assert.equal(patternMatchesUrl('*.bank.com', 'https://login.bank.com/'), true);
    assert.equal(patternMatchesUrl('*.bank.com', 'https://bank.com/'), true);
    assert.equal(patternMatchesUrl('*.bank.com', 'https://notbank.com/'), false);
  });

  it('supports path globs', () => {
    assert.equal(patternMatchesUrl('youtube.com/watch*', 'https://youtube.com/watch?v=abc'), true);
    assert.equal(patternMatchesUrl('youtube.com/watch*', 'https://youtube.com/feed'), false);
  });

  it('ignores pages that are not http(s)', () => {
    assert.equal(patternMatchesUrl('example.com', 'chrome://settings'), false);
    assert.equal(patternMatchesUrl('', 'https://example.com'), false);
    assert.equal(patternMatchesUrl('example.com', 'not a url'), false);
  });

  it('isAllowlisted reads a list', () => {
    const patterns = parseAllowlist('mail.google.com\nyoutube.com/watch*');
    assert.equal(isAllowlisted('https://mail.google.com/mail/u/0', patterns), true);
    assert.equal(isAllowlisted('https://news.site/', patterns), false);
  });
});

describe('globToRegExp', () => {
  it('escapes regex metacharacters', () => {
    const re = globToRegExp('a.b');
    assert.equal(re.test('a.b'), true);
    assert.equal(re.test('axb'), false);
  });

  it('treats * as a wildcard', () => {
    assert.equal(globToRegExp('a*c').test('abbbc'), true);
  });
});

describe('evaluateTab', () => {
  it('sleeps a tab that has been idle long enough', () => {
    const verdict = evaluate();
    assert.equal(verdict.ok, true);
    assert.equal(verdict.reason, 'ok');
    assert.equal(verdict.idleMs, 20 * 60_000);
    assert.equal(verdict.thresholdMs, 15 * 60_000);
  });

  it('respects the configured threshold', () => {
    assert.equal(evaluate({ settings: normalizeSettings({ idleMinutes: 30 }) }).reason, 'not-idle');
    assert.equal(evaluate({ settings: normalizeSettings({ idleMinutes: 5 }) }).ok, true);
  });

  it('never sleeps the active tab of a window', () => {
    assert.equal(evaluate({ tab: { active: true } }).reason, 'active');
  });

  it('never sleeps an already discarded tab', () => {
    assert.equal(evaluate({ tab: { discarded: true } }).reason, 'discarded');
  });

  it('skips pinned tabs when asked to', () => {
    assert.equal(evaluate({ tab: { pinned: true } }).reason, 'pinned');
    assert.equal(
      evaluate({ tab: { pinned: true }, settings: normalizeSettings({ skipPinned: false }) }).ok,
      true,
    );
  });

  it('skips tabs playing audio', () => {
    assert.equal(evaluate({ tab: { audible: true } }).reason, 'audible');
    assert.equal(
      evaluate({ tab: { audible: true }, settings: normalizeSettings({ skipAudible: false }) }).ok,
      true,
    );
  });

  it('skips protected pages', () => {
    assert.equal(evaluate({ tab: { url: 'chrome://settings' } }).reason, 'unsupported-url');
    assert.equal(evaluate({ tab: { url: 'chrome-extension://abc/page.html' } }).reason, 'unsupported-url');
    assert.equal(evaluate({ tab: { url: 'edge://newtab' } }).reason, 'unsupported-url');
  });

  it('honours autoDiscardable, loading and groups', () => {
    assert.equal(evaluate({ tab: { autoDiscardable: false } }).reason, 'auto-discard-off');
    assert.equal(evaluate({ tab: { status: 'loading' } }).reason, 'loading');
    assert.equal(
      evaluate({ tab: { groupId: 3 }, settings: normalizeSettings({ skipTabGroups: true }) }).reason,
      'grouped',
    );
    assert.equal(evaluate({ tab: { groupId: 3 } }).ok, true);
  });

  it('skips allowlisted sites', () => {
    const patterns = parseAllowlist('example.com');
    assert.equal(evaluate({ patterns }).reason, 'allowlisted');
  });

  it('skips tabs with unsaved input', () => {
    assert.equal(evaluate({ isDirty: true }).reason, 'dirty-form');
    assert.equal(
      evaluate({ isDirty: true, settings: normalizeSettings({ skipDirtyForms: false }) }).ok,
      true,
    );
  });

  it('skips tabs that recently failed to sleep', () => {
    assert.equal(evaluate({ backoffUntil: 1_000_000_001 }).reason, 'backoff');
    assert.equal(evaluate({ backoffUntil: 1 }).ok, true);
  });

  it('does nothing while paused', () => {
    assert.equal(evaluate({ settings: normalizeSettings({ enabled: false }) }).reason, 'disabled');
  });

  it('can skip only the waiting period when the user asks explicitly', () => {
    const justUsed = 1_000_000_000 - 120_000; // two minutes ago
    const evaluateFresh = (overrides = {}, extra = {}) =>
      evaluate(overrides, { lastActiveMs: justUsed, ...extra });

    // the timer still blocks a normal sweep...
    assert.equal(evaluateFresh().reason, 'not-idle');
    // ...but not an explicit "sleep all other tabs"
    assert.equal(evaluateFresh({}, { ignoreIdle: true }).ok, true);

    // every other rule still applies in that mode
    assert.equal(evaluateFresh({ tab: { active: true } }, { ignoreIdle: true }).reason, 'active');
    assert.equal(evaluateFresh({ tab: { pinned: true } }, { ignoreIdle: true }).reason, 'pinned');
    assert.equal(evaluateFresh({ tab: { audible: true } }, { ignoreIdle: true }).reason, 'audible');
    assert.equal(
      evaluateFresh({ patterns: parseAllowlist('example.com') }, { ignoreIdle: true }).reason,
      'allowlisted',
    );
    assert.equal(evaluateFresh({ isDirty: true }, { ignoreIdle: true }).reason, 'dirty-form');
    assert.equal(
      evaluateFresh({ tab: { autoDiscardable: false } }, { ignoreIdle: true }).reason,
      'auto-discard-off',
    );
    assert.equal(
      evaluateFresh({ tab: { url: 'chrome://settings' } }, { ignoreIdle: true }).reason,
      'unsupported-url',
    );
    assert.equal(
      evaluateFresh({ tab: { status: 'loading' } }, { ignoreIdle: true }).reason,
      'loading',
    );
  });

  it('can ignore the opted-out protections too, but never data safety', () => {
    const justUsed = 1_000_000_000 - 120_000;
    const force = (overrides = {}) =>
      evaluate(overrides, { lastActiveMs: justUsed, ignoreIdle: true, ignoreProtections: true });

    assert.equal(force({ tab: { pinned: true } }).ok, true);
    assert.equal(force({ tab: { audible: true } }).ok, true);
    assert.equal(force({ patterns: parseAllowlist('example.com') }).ok, true);
    assert.equal(
      force({ tab: { groupId: 4 }, settings: normalizeSettings({ skipTabGroups: true }) }).ok,
      true,
    );

    // things that must never be forced are still refused
    assert.equal(force({ tab: { active: true } }).reason, 'active');
    assert.equal(force({ isDirty: true }).reason, 'dirty-form');
    assert.equal(force({ tab: { autoDiscardable: false } }).reason, 'auto-discard-off');
    assert.equal(force({ tab: { url: 'chrome://settings' } }).reason, 'unsupported-url');
    assert.equal(force({ backoffUntil: 1_000_000_001 }).reason, 'backoff');
  });

  it('treats a missing timestamp as "just used"', () => {
    const verdict = evaluateTab({
      tab: baseTab,
      settings,
      now: 1_000_000_000,
      lastActiveMs: undefined,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'not-idle');
  });
});

describe('formatting', () => {
  it('formats durations', () => {
    assert.equal(formatDuration(30_000), '30s');
    assert.equal(formatDuration(5 * 60_000), '5m');
    assert.equal(formatDuration(90 * 60_000), '1h 30m');
    assert.equal(formatDuration(26 * 3_600_000), '1d 2h');
    assert.equal(formatDuration(Number.NaN), '--');
  });

  it('formats minute values', () => {
    assert.equal(formatMinutes(1), '1 min');
    assert.equal(formatMinutes(60), '1 hour');
    assert.equal(formatMinutes(120), '2 hours');
    assert.equal(formatMinutes(90), '1h 30m');
  });

  it('labels a memory figure as measured or estimated', () => {
    const measured = freedBytesLabel({ freedBytes: 1024 ** 3 }, 10);
    assert.deepEqual(measured, { text: '1.0 GB', estimated: false });

    // a flat system measurement must not render as a useless "0 MB"
    const estimated = freedBytesLabel({ freedBytes: 0 }, 35);
    assert.equal(estimated.estimated, true);
    assert.equal(estimated.text, '1.7 GB');

    assert.deepEqual(freedBytesLabel({ freedBytes: 0 }, 0), { text: '0 MB', estimated: false });
  });

  it('formats bytes', () => {
    assert.equal(formatBytes(0), '0 MB');
    assert.equal(formatBytes(1536), '2 KB');
    assert.equal(formatBytes(1024 ** 3 * 1.5), '1.5 GB');
  });
});
