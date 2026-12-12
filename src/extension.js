'use strict';

// Claude Usage Bar by Claude: shows the Claude Code plan limits (what /usage shows) in the status bar.
//
// Security notes (see SECURITY.md):
// - The OAuth access token is read from Claude Code's own credential store on each refresh,
//   kept only in memory, and sent only to https://api.anthropic.com. It is never written,
//   logged, cached on disk, or refreshed by this extension.
// - Config is read from user (global) settings only, so a workspace cannot redirect it.
// - To share one request between VS Code windows, the last usage percentages and reset
//   times, the time of the last attempt, the last error and any rate-limit wait are kept in
//   this extension's global storage (usage-state.json). That file never contains the token.

const vscode = require('vscode');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const core = require('./core');

const t = vscode.l10n.t;
const MAX_BODY = 1024 * 1024;
const LOCK_STALE_MS = 60 * 1000;
const LOCK_RETRY_MS = 3 * 1000;

let item;
let timer;
let retryTimer;
let inFlight = false;
let storageDir;
let memStore = {};

function windowLabel(w) {
  if (w.model) return t('Weekly ({0})', w.model);
  switch (w.key) {
    case 'five_hour': return t('Current session (5 hours)');
    case 'seven_day': return t('Weekly (all models)');
    case 'seven_day_opus': return t('Weekly (Opus)');
    case 'seven_day_sonnet': return t('Weekly (Sonnet)');
    default: return w.key;
  }
}

function errorMessage(err) {
  switch (err && err.code) {
    case 'keychain': return t('Could not read Claude Code\'s login from the Keychain ({0}). Sign in to Claude Code first.', err.detail || '');
    case 'credentials-file': return t('Could not read Claude Code\'s credentials file. Sign in to Claude Code first.');
    case 'credentials-format': return t('Claude Code\'s stored login is in an unexpected format.');
    case 'no-login': return t('No Claude.ai login found. Usage limits are only available when Claude Code is signed in with a Claude subscription.');
    case 'expired': return t('Claude Code\'s login token has expired. Use Claude Code once and it will refresh it.');
    case 'unauthorized': return t('The login token was rejected (401). Use Claude Code once and it will refresh it.');
    case 'rate-limited': return t('The usage service is limiting requests (429).');
    case 'http': return t('The usage service answered with status {0}.', err.detail || '?');
    case 'bad-response': return t('The usage service returned an unexpected response. Claude Code may have changed it.');
    case 'timeout': return t('The usage service did not answer in time.');
    default: return t('Could not load usage: {0}', err && err.message ? err.message : String(err));
  }
}

function settings() {
  return vscode.workspace.getConfiguration('claudeUsageBar');
}

function globalValue(section, key) {
  const info = vscode.workspace.getConfiguration(section).inspect(key);
  return info ? info.globalValue : undefined;
}

function currentConfigDir() {
  return core.resolveConfigDir({
    setting: globalValue('claudeUsageBar', 'configDir'),
    claudeEnvVars: globalValue('claudeCode', 'environmentVariables')
  });
}

function readKeychain(service) {
  return new Promise((resolve, reject) => {
    // Argument array, no shell. `-w` prints only the stored secret to our stdout pipe.
    execFile('security', ['find-generic-password', '-s', service, '-w'], { timeout: 15000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return reject(new core.UsageError('keychain', service));
      resolve(stdout.trim());
    });
  });
}

async function readCredentials(conf) {
  let raw;
  if (process.platform === 'darwin') {
    raw = await readKeychain(core.keychainService(conf));
  } else {
    try {
      raw = await fs.promises.readFile(path.join(conf.dir, '.credentials.json'), 'utf8');
    } catch {
      throw new core.UsageError('credentials-file');
    }
  }
  return core.parseCredentials(raw);
}

function fetchUsage(token) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: core.USAGE_HOST,
      path: core.USAGE_PATH,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': core.OAUTH_BETA,
        Accept: 'application/json',
        'User-Agent': 'claude-usage-bar-by-claude'
      },
      timeout: 15000
    }, (res) => {
      let body = '';
      let size = 0;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) { req.destroy(); return reject(new core.UsageError('bad-response')); }
        body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode === 401) return reject(new core.UsageError('unauthorized'));
        if (res.statusCode === 429) {
          const err = new core.UsageError('rate-limited');
          err.retryAfterMs = core.parseRetryAfter(res.headers['retry-after']);
          return reject(err);
        }
        if (res.statusCode !== 200) return reject(new core.UsageError('http', String(res.statusCode)));
        try {
          const data = JSON.parse(body);
          if (!data || typeof data !== 'object') throw new Error();
          resolve(data);
        } catch {
          reject(new core.UsageError('bad-response'));
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new core.UsageError('timeout')); });
    req.on('error', (e) => reject(e));
    req.end();
  });
}

function formatReset(date) {
  const d = core.splitDuration(date.getTime() - Date.now());
  let left;
  if (d.totalMinutes === 0) left = t('now');
  else if (d.days > 0) left = t('in {0} d {1} h', d.days, d.hours);
  else if (d.hours > 0) left = t('in {0} h {1} min', d.hours, d.minutes);
  else left = t('in {0} min', d.minutes);
  // Today: time only. Within the week: weekday and time. Further out: add the date.
  const time = { hour: 'numeric', minute: '2-digit' };
  const opts = date.toDateString() === new Date().toDateString() ? time
    : d.days < 6 ? { weekday: 'short', ...time }
      : { weekday: 'short', day: 'numeric', month: 'short', ...time };
  return `${t('Resets {0}', left)} · ${date.toLocaleString(vscode.env.language, opts)}`;
}

/** Secondary hover text in the theme's muted colour. */
function muted(text) {
  return `<span style="color:var(--vscode-descriptionForeground);">${core.escapeHtml(text)}</span>`;
}

function clock(ms) {
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString(vscode.env.language, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(vscode.env.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function intervalMs() {
  return Math.max(60, Number(settings().get('refreshIntervalSeconds', 180)) || 180) * 1000;
}

// --- State shared by all windows (no secrets) -------------------------------------------

function storePath() {
  return path.join(storageDir, 'usage-state.json');
}

async function readStore() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(storePath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) memStore = parsed;
  } catch {
    // Missing or unreadable: fall back to what this window last knew.
  }
  return memStore;
}

async function writeStore(store) {
  memStore = store;
  try {
    await fs.promises.mkdir(storageDir, { recursive: true });
    const tmp = `${storePath()}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(store), { mode: 0o600 });
    await fs.promises.rename(tmp, storePath());
  } catch {
    // Not fatal: this window still has the state in memory.
  }
}

/** Cross-window lock so windows opening together send one request, not one each. */
async function acquireLock() {
  const lock = path.join(storageDir, 'fetch.lock');
  try {
    await fs.promises.mkdir(storageDir, { recursive: true });
  } catch {
    return true;
  }
  for (let i = 0; i < 2; i++) {
    try {
      await (await fs.promises.open(lock, 'wx')).close();
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return true; // Storage unusable: don't block fetching.
      try {
        const st = await fs.promises.stat(lock);
        if (Date.now() - st.mtimeMs < LOCK_STALE_MS) return false;
        await fs.promises.unlink(lock);
      } catch {
        // Released meanwhile: try again.
      }
    }
  }
  return false;
}

async function releaseLock() {
  try {
    await fs.promises.unlink(path.join(storageDir, 'fetch.lock'));
  } catch {
    // Already gone.
  }
}

// --- Rendering ----------------------------------------------------------------------------

function inCooldown(entry) {
  return typeof entry.cooldownUntil === 'number' && Date.now() < entry.cooldownUntil;
}

function show(entry) {
  // Nothing known yet (another window is fetching): keep the loading text.
  if (!entry.data && !entry.error) return;
  const windows = entry.data ? core.usageWindows(entry.data) : [];
  if (windows.length === 0 || (entry.error && core.isAuthError(entry.error.code))) {
    renderError(entry);
  } else {
    render(windows, entry);
  }
}

function render(windows, entry) {
  const stale = Boolean(entry.error);
  const five = core.windowPercent(windows, 'five_hour');
  const week = core.windowPercent(windows, 'seven_day');
  const parts = [];
  if (five !== null) parts.push(t('5h {0}%', Math.round(five)));
  if (week !== null) parts.push(t('7d {0}%', Math.round(week)));
  item.text = `${stale ? '$(warning)' : '$(pulse)'} ${parts.length ? parts.join(' · ') : t('Claude usage')}`;

  const warn = settings().get('warningThreshold', 70);
  const err = settings().get('errorThreshold', 90);
  const lvl = core.level(windows.map((w) => w.percent), warn, err);
  item.backgroundColor = lvl === 'error'
    ? new vscode.ThemeColor('statusBarItem.errorBackground')
    : lvl === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

  const md = new vscode.MarkdownString();
  md.supportThemeIcons = true;
  md.supportHtml = true;
  md.appendMarkdown(`$(pulse) **${t('Claude usage limits')}**\n\n`);
  for (const w of windows) {
    const pct = Math.round(w.percent);
    const color = core.LEVEL_COLORS[core.level([w.percent], warn, err)];
    md.appendMarkdown(`**${core.escapeHtml(windowLabel(w))}** &nbsp; **<span style="color:${color};">${pct}%</span>**  \n`);
    md.appendMarkdown(`![${pct}%](${core.meterSvg(w.percent, color)})  \n`);
    md.appendMarkdown(w.resetsAt ? `${muted(formatReset(w.resetsAt))}\n\n` : '\n');
  }
  md.appendMarkdown('---\n\n');
  if (stale) {
    md.appendMarkdown('$(warning) ');
    md.appendText(errorMessage(entry.error));
    md.appendMarkdown('\n\n');
  }
  md.appendMarkdown(muted(inCooldown(entry)
    ? t('Updated {0} · Next attempt at {1}', clock(entry.fetchedAt), clock(entry.cooldownUntil))
    : t('Updated {0} · Click to refresh', clock(entry.fetchedAt))));
  item.tooltip = md;
}

function renderError(entry) {
  item.text = '$(pulse) Claude: ?';
  item.backgroundColor = undefined;
  const msg = entry.error ? errorMessage(entry.error) : errorMessage({ code: 'bad-response' });
  const next = inCooldown(entry) ? t('Next attempt at {0}.', clock(entry.cooldownUntil)) : t('Click to retry.');
  item.tooltip = `Claude Usage Bar by Claude: ${msg}\n\n${next}`;
}

// --- Refresh ------------------------------------------------------------------------------

function laterRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    refresh(false);
  }, LOCK_RETRY_MS);
}

function errorRecord(err) {
  if (err instanceof core.UsageError) return { code: err.code, detail: err.detail };
  return { code: 'other', message: err && err.message ? String(err.message) : String(err) };
}

async function refresh(manual = false) {
  if (inFlight) return;
  inFlight = true;
  try {
    // Keyed by config folder, so accounts (e.g. switched with Multiseat) keep separate state.
    const conf = currentConfigDir();
    const account = conf.dir;
    let entry = (await readStore())[account] || {};
    const action = core.nextAction({ attemptedAt: entry.attemptedAt, cooldownUntil: entry.cooldownUntil, intervalMs: intervalMs(), manual });

    if (action === 'cooldown' && manual) {
      vscode.window.setStatusBarMessage(t('Claude usage is rate limited. Next attempt at {0}.', clock(entry.cooldownUntil)), 5000);
    }
    if (action !== 'fetch') return show(entry);
    if (!(await acquireLock())) {
      // Another window is fetching right now; pick up its result shortly.
      laterRetry();
      return show(entry);
    }

    try {
      item.text = item.text.replace(/^\$\([^)]*\)/, '$(sync~spin)');
      const now = Date.now();
      try {
        const creds = await readCredentials(conf);
        // We deliberately never refresh the token ourselves: rotating the refresh token
        // could sign Claude Code out. Claude Code refreshes it on its next request.
        if (core.isExpired(creds)) throw new core.UsageError('expired');
        const data = await fetchUsage(creds.accessToken);
        if (core.usageWindows(data).length === 0) throw new core.UsageError('bad-response');
        entry = { data: core.slimUsage(data), fetchedAt: now, attemptedAt: now };
      } catch (err) {
        entry = { ...entry, attemptedAt: now, error: errorRecord(err) };
        delete entry.cooldownUntil;
        if (err && err.code === 'rate-limited') {
          entry.strikes = (entry.strikes || 0) + 1;
          entry.cooldownUntil = now + core.cooldownMs(err.retryAfterMs, entry.strikes);
        } else {
          delete entry.strikes;
        }
      }
      const store = await readStore();
      store[account] = entry;
      await writeStore(store);
    } finally {
      await releaseLock();
    }
    show(entry);
  } finally {
    inFlight = false;
  }
}

// The extension used to be "Claude Usage Gauge Bar" with `claudeUsageGauge.*` settings.
// Copy the user's old values once, so renaming doesn't reset their configuration.
const LEGACY_SECTION = 'claudeUsageGauge';
const SETTING_KEYS = ['configDir', 'refreshIntervalSeconds', 'warningThreshold', 'errorThreshold'];

async function migrateLegacySettings(context) {
  if (context.globalState.get('legacySettingsMigrated')) return;
  try {
    const legacy = vscode.workspace.getConfiguration(LEGACY_SECTION);
    for (const key of SETTING_KEYS) {
      const old = legacy.inspect(key);
      const current = settings().inspect(key);
      if (old && old.globalValue !== undefined && (!current || current.globalValue === undefined)) {
        await settings().update(key, old.globalValue, vscode.ConfigurationTarget.Global);
      }
    }
    await context.globalState.update('legacySettingsMigrated', true);
  } catch {
    // Try again on the next start.
  }
}

function schedule() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => refresh(false), intervalMs());
}

function activate(context) {
  storageDir = context.globalStorageUri.fsPath;
  item = vscode.window.createStatusBarItem('claudeUsageBar.status', vscode.StatusBarAlignment.Right, 100);
  item.name = 'Claude Usage Bar by Claude';
  item.command = 'claudeUsageBar.refresh';
  item.text = '$(pulse) Claude…';
  item.show();

  context.subscriptions.push(
    item,
    vscode.commands.registerCommand('claudeUsageBar.refresh', () => refresh(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeUsageBar.refreshIntervalSeconds')) schedule();
      // Thresholds re-render from the stored numbers; a new config folder (e.g. a Multiseat
      // account switch via claudeCode.environmentVariables) has no stored entry and fetches.
      if (e.affectsConfiguration('claudeUsageBar') || e.affectsConfiguration('claudeCode.environmentVariables')) refresh(false);
    }),
    // Cheap: reads the shared state, and only fetches if no window has done so recently.
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) refresh(false);
    }),
    { dispose: () => { if (timer) clearInterval(timer); if (retryTimer) clearTimeout(retryTimer); } }
  );

  migrateLegacySettings(context).finally(() => {
    schedule();
    refresh(false);
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
