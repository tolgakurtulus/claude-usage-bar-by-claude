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

test('splitDuration and meter', () => {
  assert.deepEqual(core.splitDuration(-5000), { days: 0, hours: 0, minutes: 0, totalMinutes: 0 });
  assert.deepEqual(core.splitDuration((26 * 60 + 5) * 60000), { days: 1, hours: 2, minutes: 5, totalMinutes: 1565 });
  assert.equal(core.meter(0), '░░░░░░░░░░');
  assert.equal(core.meter(42), '████░░░░░░');
  assert.equal(core.meter(250), '██████████');
});
