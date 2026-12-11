'use strict';

// Claude Usage Gauge Bar: shows the Claude Code plan limits (what /usage shows) in the status bar.
//
// Security notes (see SECURITY.md):
// - The OAuth access token is read from Claude Code's own credential store on each refresh,
//   kept only in memory, and sent only to https://api.anthropic.com. It is never written,
//   logged, cached on disk, or refreshed by this extension.
// - Config is read from user (global) settings only, so a workspace cannot redirect it.

const vscode = require('vscode');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const core = require('./core');

const t = vscode.l10n.t;
const MAX_BODY = 1024 * 1024;
const RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;

let item;
let timer;
let lastFetch = 0;
let cooldownUntil = 0;
let inFlight = false;

function windowLabel(key) {
  switch (key) {
    case 'five_hour': return t('Current session (5 hours)');
    case 'seven_day': return t('Weekly (all models)');
    case 'seven_day_opus': return t('Weekly (Opus)');
    case 'seven_day_sonnet': return t('Weekly (Sonnet)');
    case 'seven_day_overage_included': return t('Weekly (including extra usage)');
    default: return key;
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
    case 'rate-limited': return t('Too many requests (429). Retrying in a few minutes.');
    case 'http': return t('The usage service answered with status {0}.', err.detail || '?');
    case 'bad-response': return t('The usage service returned an unexpected response. Claude Code may have changed it.');
    case 'timeout': return t('The usage service did not answer in time.');
    default: return t('Could not load usage: {0}', err && err.message ? err.message : String(err));
  }
}

function settings() {
  return vscode.workspace.getConfiguration('claudeUsageGauge');
}

function globalValue(section, key) {
  const info = vscode.workspace.getConfiguration(section).inspect(key);
  return info ? info.globalValue : undefined;
}

function currentConfigDir() {
  return core.resolveConfigDir({
    setting: globalValue('claudeUsageGauge', 'configDir'),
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
        'User-Agent': 'claude-usage-gauge-bar'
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
        if (res.statusCode === 429) return reject(new core.UsageError('rate-limited'));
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
  const when = date.toLocaleString(vscode.env.language, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `${when} (${left})`;
}

function render(data) {
  const windows = core.usageWindows(data);
  if (windows.length === 0) throw new core.UsageError('bad-response');

  const five = core.windowPercent(windows, 'five_hour');
  const week = core.windowPercent(windows, 'seven_day');
  const parts = [];
  if (five !== null) parts.push(t('5h {0}%', Math.round(five)));
  if (week !== null) parts.push(t('7d {0}%', Math.round(week)));
  item.text = `$(pulse) ${parts.length ? parts.join(' · ') : t('Claude usage')}`;

  const lvl = core.level(windows.map((w) => w.percent), settings().get('warningThreshold', 70), settings().get('errorThreshold', 90));
  item.backgroundColor = lvl === 'error'
    ? new vscode.ThemeColor('statusBarItem.errorBackground')
    : lvl === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

  const md = new vscode.MarkdownString();
  md.supportThemeIcons = true;
  md.appendMarkdown(`**${t('Claude usage limits')}**\n\n`);
  for (const w of windows) {
    md.appendMarkdown(`**${windowLabel(w.key)}**: ${t('{0}% used', Math.round(w.percent))}  \n`);
    md.appendMarkdown(`\`${core.meter(w.percent)}\`  \n`);
    md.appendMarkdown(w.resetsAt ? `${t('Resets {0}', formatReset(w.resetsAt))}\n\n` : '\n');
  }
  const time = new Date().toLocaleTimeString(vscode.env.language, { hour: '2-digit', minute: '2-digit' });
  md.appendMarkdown(`---\n\n${t('Updated {0} · Click to refresh', time)}`);
  item.tooltip = md;
}

function renderError(err) {
  item.text = '$(pulse) Claude: ?';
  item.backgroundColor = undefined;
  item.tooltip = `Claude Usage Gauge Bar: ${errorMessage(err)}\n\n${t('Click to retry.')}`;
}

async function refresh(manual = false) {
  if (inFlight) return;
  if (!manual && Date.now() < cooldownUntil) return;
  inFlight = true;
  const previous = item.text;
  item.text = previous.replace('$(pulse)', '$(sync~spin)');
  try {
    const creds = await readCredentials(currentConfigDir());
    // We deliberately never refresh the token ourselves: rotating the refresh token
    // could sign Claude Code out. Claude Code refreshes it on its next request.
    if (core.isExpired(creds)) throw new core.UsageError('expired');
    const data = await fetchUsage(creds.accessToken);
    render(data);
  } catch (err) {
    if (err && err.code === 'rate-limited') cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
    renderError(err);
  } finally {
    lastFetch = Date.now();
    inFlight = false;
  }
}

function schedule() {
  if (timer) clearInterval(timer);
  const seconds = Math.max(60, Number(settings().get('refreshIntervalSeconds', 180)) || 180);
  timer = setInterval(() => refresh(false), seconds * 1000);
}

function activate(context) {
  item = vscode.window.createStatusBarItem('claudeUsageGauge.status', vscode.StatusBarAlignment.Right, 100);
  item.name = 'Claude Usage Gauge Bar';
  item.command = 'claudeUsageGauge.refresh';
  item.text = '$(pulse) Claude…';
  item.show();

  context.subscriptions.push(
    item,
    vscode.commands.registerCommand('claudeUsageGauge.refresh', () => refresh(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeUsageGauge.refreshIntervalSeconds')) schedule();
      // Switching accounts (e.g. with Multiseat) changes claudeCode.environmentVariables.
      if (e.affectsConfiguration('claudeUsageGauge') || e.affectsConfiguration('claudeCode.environmentVariables')) refresh(true);
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && Date.now() - lastFetch > 60000) refresh(false);
    }),
    { dispose: () => timer && clearInterval(timer) }
  );

  schedule();
  refresh(true);
}

function deactivate() {}

module.exports = { activate, deactivate };
