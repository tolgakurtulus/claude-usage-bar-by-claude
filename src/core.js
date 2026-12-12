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
// Per-model weekly limits (see modelWindows) follow these.
const WINDOW_KEYS = [
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet'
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

function validWindow(w) {
  return Boolean(w) && typeof w.utilization === 'number' && Number.isFinite(w.utilization);
}

/** A per-model limit's display name ("Fable"), cleaned for the hover, or '' if unusable. */
function modelName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[\p{Cc}\p{Cf}*_`[\]<>\\]/gu, '').trim().slice(0, 64);
}

/**
 * Per-model weekly limits ("Weekly (Fable)"), as Claude Code's usage panel shows them: entries of
 * `limits` with kind `weekly_scoped` and a model scope. Falls back to `seven_day_overage_included`,
 * which Claude Code labels the Fable limit.
 */
function modelWindows(data) {
  const out = [];
  if (Array.isArray(data.limits)) {
    for (const l of data.limits) {
      if (!l || l.kind !== 'weekly_scoped' || !l.scope || !l.scope.model) continue;
      const model = modelName(l.scope.model.display_name);
      const raw = { utilization: l.percent, resets_at: l.resets_at };
      if (model && validWindow(raw)) out.push({ key: `model:${model}`, model, raw });
    }
  }
  if (out.length === 0 && validWindow(data.seven_day_overage_included)) {
    out.push({ key: 'seven_day_overage_included', model: 'Fable', raw: data.seven_day_overage_included });
  }
  return out;
}

function rawWindows(data) {
  if (!data || typeof data !== 'object') return [];
  const fixed = WINDOW_KEYS.filter((key) => validWindow(data[key])).map((key) => ({ key, raw: data[key] }));
  return fixed.concat(modelWindows(data));
}

/**
 * Limit windows present in the response, in hover order, as { key, model?, percent, resetsAt }.
 * Percent is 0–100. `model` is set for per-model weekly limits.
 */
function usageWindows(data) {
  return rawWindows(data).map(({ key, model, raw }) => {
    const reset = raw.resets_at ? new Date(raw.resets_at) : null;
    return {
      key,
      ...(model ? { model } : {}),
      percent: clampPercent(raw.utilization),
      resetsAt: reset && !isNaN(reset) ? reset : null
    };
  });
}

/** Only what we display (utilization and reset time per window, model names), for storing on disk. */
function slimUsage(data) {
  const out = {};
  const slim = (w) => ({ utilization: w.utilization, resets_at: typeof w.resets_at === 'string' ? w.resets_at : null });
  for (const { key, model, raw } of rawWindows(data)) {
    if (key.startsWith('model:')) {
      const { utilization: percent, resets_at } = slim(raw);
      (out.limits = out.limits || []).push({ kind: 'weekly_scoped', percent, resets_at, scope: { model: { display_name: model } } });
    } else {
      out[key] = slim(raw);
    }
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

// Rate-limit handling. The usage endpoint is rate limited per login; that budget is shared by
// every VS Code window running this extension and likely with Claude Code's own /usage.
const MIN_COOLDOWN_MS = 60 * 1000;
const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
const MANUAL_MIN_AGE_MS = 15 * 1000;

const AUTH_ERRORS = new Set(['keychain', 'credentials-file', 'credentials-format', 'no-login', 'expired', 'unauthorized']);

/** Parses a Retry-After header (delta seconds or HTTP date) into milliseconds, or null. */
function parseRetryAfter(value, now = Date.now()) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string' || !value.trim()) return null;
  const s = value.trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  if (!/[a-z]/i.test(s)) return null; // HTTP dates have day/month names; Date.parse('-5') is a year.
  const at = Date.parse(s);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/**
 * How long to wait after a 429 (`strikes` = consecutive 429s, starting at 1). Without
 * Retry-After it backs off 10, 20, 40, 60, 60… minutes. A first Retry-After is honored
 * (clamped); from the second 429 in a row the longer of Retry-After and the backoff wins,
 * so a short Retry-After cannot keep us retrying every minute.
 */
function cooldownMs(retryAfterMs, strikes) {
  const n = Math.max(1, Math.floor(Number(strikes) || 1));
  const backoff = Math.min(MAX_BACKOFF_MS, DEFAULT_COOLDOWN_MS * 2 ** Math.min(n - 1, 10));
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs)) return backoff;
  const asked = Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_COOLDOWN_MS, retryAfterMs));
  return n >= 2 ? Math.max(asked, backoff) : asked;
}

/**
 * Whether to call the API now: 'cooldown' (rate limited, don't), 'cached' (the last
 * attempt, from any window, is recent enough) or 'fetch'. A manual click skips the
 * interval but never the cooldown.
 */
function nextAction({ now = Date.now(), attemptedAt, cooldownUntil, intervalMs, manual = false }) {
  if (typeof cooldownUntil === 'number' && now < cooldownUntil) return 'cooldown';
  if (typeof attemptedAt !== 'number') return 'fetch';
  const age = now - attemptedAt;
  const minAge = manual ? MANUAL_MIN_AGE_MS : intervalMs * 0.9;
  return age >= 0 && age < minAge ? 'cached' : 'fetch';
}

/** Login problems: showing old numbers would hide that the user has to act. */
function isAuthError(code) {
  return AUTH_ERRORS.has(code);
}

// Hover meter colours, readable on light and dark themes (an <img> can't use theme variables).
const LEVEL_COLORS = { normal: '#3794FF', warning: '#D29922', error: '#F14C4C' };

/**
 * A thin rounded progress bar as an SVG data URI, for a Markdown image in the hover.
 * Base64 so the URI has no characters that would end the Markdown link early.
 */
function meterSvg(percent, color, width = 240, height = 6) {
  const r = height / 2;
  const p = clampPercent(percent);
  const fill = p > 0 ? Math.max(height, Math.round((p / 100) * width)) : 0;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<rect width="${width}" height="${height}" rx="${r}" fill="#808080" fill-opacity="0.25"/>`
    + (fill ? `<rect width="${fill}" height="${height}" rx="${r}" fill="${color}"/>` : '')
    + '</svg>';
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

/** Escapes text placed inside the hover's HTML spans. */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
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
  slimUsage,
  windowPercent,
  level,
  splitDuration,
  LEVEL_COLORS,
  meterSvg,
  escapeHtml,
  parseRetryAfter,
  cooldownMs,
  nextAction,
  isAuthError
};
