'use strict';

// Pure helpers with no VS Code dependency, so they can be unit tested with `node --test`.

const crypto = require('crypto');
const os = require('os');
const path = require('path');

const KEYCHAIN_BASE = 'Claude Code-credentials';
const USAGE_HOST = 'api.anthropic.com';
const USAGE_PATH = '/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';

// Order in which limit windows are listed in the tooltip.
const WINDOW_KEYS = [
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_overage_included'
];

class UsageError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

function expandHome(p, home = os.homedir()) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

/** CLAUDE_CONFIG_DIR from the Claude Code extension's `claudeCode.environmentVariables` (last one wins). */
function configDirFromClaudeEnv(vars) {
  if (!Array.isArray(vars)) return '';
  let found = '';
  for (const v of vars) {
    if (v && v.name === 'CLAUDE_CONFIG_DIR' && typeof v.value === 'string' && v.value.trim()) {
      found = v.value.trim();
    }
  }
  return found;
}

/**
 * Which Claude Code config folder to follow, in priority order:
 * our own setting, the Claude Code extension's env vars, the process env, then ~/.claude.
 */
function resolveConfigDir({ setting, claudeEnvVars, env = process.env, home = os.homedir() } = {}) {
  const candidates = [
    ['setting', (setting || '').trim()],
    ['claudeCode', configDirFromClaudeEnv(claudeEnvVars)],
    ['env', ((env && env.CLAUDE_CONFIG_DIR) || '').trim()]
  ];
  for (const [source, value] of candidates) {
    if (value) return { dir: expandHome(value, home), custom: true, source };
  }
  return { dir: path.join(home, '.claude'), custom: false, source: 'default' };
}

/**
 * Claude Code names its macOS Keychain entry "Claude Code-credentials", and when
 * CLAUDE_CONFIG_DIR is set it appends the first 8 hex chars of sha256(config dir).
 */
function keychainService(conf) {
  if (!conf || !conf.custom) return KEYCHAIN_BASE;
  const hash = crypto.createHash('sha256').update(conf.dir).digest('hex').slice(0, 8);
  return `${KEYCHAIN_BASE}-${hash}`;
}

/** Extracts only what we need from the stored credentials. Never include the token in errors. */
function parseCredentials(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError('credentials-format');
  }
  const oauth = parsed && parsed.claudeAiOauth;
  if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
    throw new UsageError('no-login');
  }
  return {
    accessToken: oauth.accessToken,
    expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null
  };
}

function isExpired(creds, now = Date.now()) {
  return creds.expiresAt !== null && creds.expiresAt <= now;
}

function clampPercent(n) {
  return Math.max(0, Math.min(100, n));
}

/** Known limit windows present in the response, as { key, percent, resetsAt }. Percent is 0–100. */
function usageWindows(data) {
  if (!data || typeof data !== 'object') return [];
  const out = [];
  for (const key of WINDOW_KEYS) {
    const w = data[key];
    if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) continue;
    const reset = w.resets_at ? new Date(w.resets_at) : null;
    out.push({
      key,
      percent: clampPercent(w.utilization),
      resetsAt: reset && !isNaN(reset) ? reset : null
    });
  }
  return out;
}

function windowPercent(windows, key) {
  const w = windows.find((x) => x.key === key);
  return w ? w.percent : null;
}

/** 'error' | 'warning' | 'normal' for the highest of the given percentages. */
function level(percents, warnAt, errorAt) {
  const max = Math.max(0, ...percents.filter((p) => typeof p === 'number'));
  if (max >= errorAt) return 'error';
  if (max >= warnAt) return 'warning';
  return 'normal';
}

/** Splits a duration into whole days, hours and minutes (rounded to the minute, never negative). */
function splitDuration(ms) {
  const total = Math.max(0, Math.round(ms / 60000));
  return { days: Math.floor(total / 1440), hours: Math.floor((total % 1440) / 60), minutes: total % 60, totalMinutes: total };
}

function meter(percent, width = 10) {
  const filled = Math.round((clampPercent(percent) / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

module.exports = {
  KEYCHAIN_BASE,
  USAGE_HOST,
  USAGE_PATH,
  OAUTH_BETA,
  WINDOW_KEYS,
  UsageError,
  expandHome,
  configDirFromClaudeEnv,
  resolveConfigDir,
  keychainService,
  parseCredentials,
  isExpired,
  usageWindows,
  windowPercent,
  level,
  splitDuration,
  meter
};
