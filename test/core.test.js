'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const core = require('../src/core');

const HOME = '/home/u';

test('resolveConfigDir: default is ~/.claude and not custom', () => {
  const c = core.resolveConfigDir({ env: {}, home: HOME });
  assert.deepEqual(c, { dir: path.join(HOME, '.claude'), custom: false, source: 'default' });
});

test('resolveConfigDir: priority setting > claudeCode env vars > process env', () => {
  const vars = [{ name: 'CLAUDE_CONFIG_DIR', value: '/a' }];
  const env = { CLAUDE_CONFIG_DIR: '/b' };
  assert.equal(core.resolveConfigDir({ setting: '/s', claudeEnvVars: vars, env, home: HOME }).source, 'setting');
  assert.equal(core.resolveConfigDir({ setting: ' ', claudeEnvVars: vars, env, home: HOME }).dir, '/a');
  assert.equal(core.resolveConfigDir({ claudeEnvVars: [], env, home: HOME }).dir, '/b');
});

test('resolveConfigDir: expands ~ and uses the last CLAUDE_CONFIG_DIR entry', () => {
  const vars = [
    { name: 'OTHER', value: 'x' },
    { name: 'CLAUDE_CONFIG_DIR', value: '/first' },
    { name: 'CLAUDE_CONFIG_DIR', value: '~/.claude-work' }
  ];
  assert.equal(core.resolveConfigDir({ claudeEnvVars: vars, env: {}, home: HOME }).dir, path.join(HOME, '.claude-work'));
});

test('configDirFromClaudeEnv ignores malformed input', () => {
  assert.equal(core.configDirFromClaudeEnv(undefined), '');
  assert.equal(core.configDirFromClaudeEnv({}), '');
  assert.equal(core.configDirFromClaudeEnv([null, { name: 'CLAUDE_CONFIG_DIR', value: 3 }]), '');
});

test('keychainService: plain name by default, hashed suffix for a custom dir', () => {
  assert.equal(core.keychainService({ dir: '/x', custom: false }), 'Claude Code-credentials');
  const dir = '/Users/someone/.claude-work';
  const hash = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
  assert.equal(core.keychainService({ dir, custom: true }), `Claude Code-credentials-${hash}`);
});

test('parseCredentials: extracts token and expiry', () => {
  const raw = JSON.stringify({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'r', expiresAt: 123 } });
  assert.deepEqual(core.parseCredentials(raw), { accessToken: 'tok', expiresAt: 123 });
});

test('parseCredentials: errors never contain the input', () => {
  const secret = 'sk-ant-SECRET-not-json';
  assert.throws(() => core.parseCredentials(secret), (e) => e.code === 'credentials-format' && !e.message.includes('SECRET'));
  assert.throws(() => core.parseCredentials('{"other":1}'), (e) => e.code === 'no-login');
  assert.throws(() => core.parseCredentials('{"claudeAiOauth":{"accessToken":""}}'), (e) => e.code === 'no-login');
});

test('isExpired', () => {
  assert.equal(core.isExpired({ expiresAt: null }, 1000), false);
  assert.equal(core.isExpired({ expiresAt: 999 }, 1000), true);
  assert.equal(core.isExpired({ expiresAt: 2000 }, 1000), false);
});

test('usageWindows: keeps known windows in order, clamps, parses dates, skips nulls', () => {
  const data = {
    seven_day: { utilization: 18.4, resets_at: '2026-12-10T09:00:00Z' },
    five_hour: { utilization: 142, resets_at: null },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 'x' },
    extra_usage: { is_enabled: false }
  };
  const w = core.usageWindows(data);
  assert.deepEqual(w.map((x) => x.key), ['five_hour', 'seven_day']);
  assert.equal(w[0].percent, 100);
  assert.equal(w[0].resetsAt, null);
  assert.equal(w[1].resetsAt.toISOString(), '2026-12-10T09:00:00.000Z');
  assert.equal(core.windowPercent(w, 'seven_day'), 18.4);
  assert.equal(core.windowPercent(w, 'seven_day_opus'), null);
});

test('usageWindows: per-model weekly limits from limits[weekly_scoped], else seven_day_overage_included', () => {
  const reset = '2026-12-18T15:00:00+00:00';
  const fable = (extra) => ({ kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: reset, scope: { model: { id: null, display_name: 'Fable' } }, ...extra });
  const w = core.usageWindows({
    seven_day: { utilization: 13, resets_at: reset },
    limits: [
      { kind: 'session', percent: 0, resets_at: reset, scope: null },
      { kind: 'weekly_all', percent: 13, resets_at: reset, scope: null },
      fable(),
      { kind: 'team_weekly', percent: 5, resets_at: reset, scope: { surface: { display_name: 'Chats' } } },
      fable({ percent: 'bad', scope: { model: { display_name: 'Other' } } }),
      null
    ],
    seven_day_overage_included: { utilization: 12, resets_at: reset }
  });
  assert.deepEqual(w.map((x) => [x.key, x.model, x.percent]), [['seven_day', undefined, 13], ['model:Fable', 'Fable', 0]]);
  assert.equal(w[1].resetsAt.toISOString(), '2026-12-18T15:00:00.000Z');

  const legacy = core.usageWindows({ seven_day_overage_included: { utilization: 40, resets_at: null } });
  assert.deepEqual(legacy.map((x) => [x.key, x.model, x.percent]), [['seven_day_overage_included', 'Fable', 40]]);
  const odd = core.usageWindows({ limits: [fable({ scope: { model: { display_name: 'a*_`<>b' } } })] });
  assert.equal(odd[0].model, 'ab');
});

test('usageWindows: tolerates garbage', () => {
  assert.deepEqual(core.usageWindows(null), []);
  assert.deepEqual(core.usageWindows('x'), []);
  assert.deepEqual(core.usageWindows({ five_hour: { utilization: 5, resets_at: 'not a date' } })[0].resetsAt, null);
});

test('level', () => {
  assert.equal(core.level([10, 20], 70, 90), 'normal');
  assert.equal(core.level([70, 20], 70, 90), 'warning');
  assert.equal(core.level([10, 95], 70, 90), 'error');
  assert.equal(core.level([], 70, 90), 'normal');
});

test('splitDuration', () => {
  assert.deepEqual(core.splitDuration(-5000), { days: 0, hours: 0, minutes: 0, totalMinutes: 0 });
  assert.deepEqual(core.splitDuration((26 * 60 + 5) * 60000), { days: 1, hours: 2, minutes: 5, totalMinutes: 1565 });
});

test('meterSvg: track plus a clamped, rounded fill', () => {
  const decode = (uri) => {
    assert.ok(uri.startsWith('data:image/svg+xml;base64,'));
    assert.doesNotMatch(uri, /[\s()]/);
    return Buffer.from(uri.split(',')[1], 'base64').toString();
  };
  const half = decode(core.meterSvg(50, '#123456', 200, 6));
  assert.match(half, /<rect width="100" height="6" rx="3" fill="#123456"\/>/);
  assert.equal((decode(core.meterSvg(0, '#000')).match(/<rect/g) || []).length, 1);
  assert.match(decode(core.meterSvg(1, '#000', 240, 6)), /<rect width="6" /);
  assert.match(decode(core.meterSvg(250, '#000', 240, 6)), /<rect width="240" height="6" rx="3" fill="#000"/);
});

test('escapeHtml', () => {
  assert.equal(core.escapeHtml('a <b> & "c"'), 'a &lt;b&gt; &amp; &quot;c&quot;');
});

test('parseRetryAfter: seconds, HTTP date, garbage', () => {
  const now = Date.parse('2026-12-11T10:00:00Z');
  assert.equal(core.parseRetryAfter('120', now), 120000);
  assert.equal(core.parseRetryAfter([' 30 '], now), 30000);
  assert.equal(core.parseRetryAfter('Fri, 11 Dec 2026 10:05:00 GMT', now), 300000);
  assert.equal(core.parseRetryAfter('Fri, 11 Dec 2026 09:00:00 GMT', now), 0);
  assert.equal(core.parseRetryAfter(undefined, now), null);
  assert.equal(core.parseRetryAfter('soon', now), null);
  assert.equal(core.parseRetryAfter('-5', now), null);
});

test('cooldownMs: honors Retry-After within bounds, else backs off', () => {
  const min = 60 * 1000;
  assert.equal(core.cooldownMs(5000, 1), min);
  assert.equal(core.cooldownMs(0, 1), min);
  assert.equal(core.cooldownMs(15 * min, 1), 15 * min);
  assert.equal(core.cooldownMs(48 * 60 * min, 1), 6 * 60 * min);
  assert.equal(core.cooldownMs(null, 1), 10 * min);
  assert.equal(core.cooldownMs(null, 2), 20 * min);
  assert.equal(core.cooldownMs(null, 3), 40 * min);
  assert.equal(core.cooldownMs(null, 4), 60 * min);
  assert.equal(core.cooldownMs(null, 500), 60 * min);
  assert.equal(core.cooldownMs(undefined, undefined), 10 * min);
});

test('nextAction: cooldown wins, even for a manual click', () => {
  const now = 1_000_000;
  const interval = 180000;
  assert.equal(core.nextAction({ now, cooldownUntil: now + 1, intervalMs: interval, manual: true }), 'cooldown');
  assert.equal(core.nextAction({ now, cooldownUntil: now, intervalMs: interval }), 'fetch');
});

test('nextAction: shares recent attempts, manual click only debounced', () => {
  const now = 1_000_000;
  const interval = 180000;
  assert.equal(core.nextAction({ now, intervalMs: interval }), 'fetch');
  assert.equal(core.nextAction({ now, attemptedAt: now - 60000, intervalMs: interval }), 'cached');
  assert.equal(core.nextAction({ now, attemptedAt: now - 170000, intervalMs: interval }), 'fetch');
  assert.equal(core.nextAction({ now, attemptedAt: now - 60000, intervalMs: interval, manual: true }), 'fetch');
  assert.equal(core.nextAction({ now, attemptedAt: now - 5000, intervalMs: interval, manual: true }), 'cached');
  // Clock moved backwards: don't trust the stored time.
  assert.equal(core.nextAction({ now, attemptedAt: now + 60000, intervalMs: interval }), 'fetch');
});

test('isAuthError', () => {
  assert.equal(core.isAuthError('unauthorized'), true);
  assert.equal(core.isAuthError('expired'), true);
  assert.equal(core.isAuthError('rate-limited'), false);
  assert.equal(core.isAuthError('timeout'), false);
});

test('cooldownMs: a short Retry-After cannot stop the backoff from growing', () => {
  const min = 60 * 1000;
  assert.equal(core.cooldownMs(min, 1), min);
  assert.equal(core.cooldownMs(min, 2), 20 * min);
  assert.equal(core.cooldownMs(90 * min, 2), 90 * min);
});

test('slimUsage keeps only utilization and reset time of known windows', () => {
  const slim = core.slimUsage({
    five_hour: { utilization: 42, resets_at: '2026-12-10T09:00:00Z', secret_field: 'x' },
    seven_day: { utilization: 18, resets_at: 5 },
    seven_day_opus: null,
    extra_usage: { is_enabled: true, monthly_limit: 100 },
    account: { email: 'someone@example.com' }
  });
  assert.deepEqual(slim, {
    five_hour: { utilization: 42, resets_at: '2026-12-10T09:00:00Z' },
    seven_day: { utilization: 18, resets_at: null }
  });
  assert.deepEqual(core.usageWindows(slim).map((w) => w.key), ['five_hour', 'seven_day']);
  assert.deepEqual(core.slimUsage(null), {});

  const withModel = core.slimUsage({
    limits: [{ kind: 'weekly_scoped', percent: 9, resets_at: 'r', is_active: false, scope: { model: { id: 'x', display_name: 'Fable' } } }]
  });
  assert.deepEqual(withModel, { limits: [{ kind: 'weekly_scoped', percent: 9, resets_at: 'r', scope: { model: { display_name: 'Fable' } } }] });
  assert.deepEqual(core.usageWindows(withModel).map((w) => w.key), ['model:Fable']);
});
