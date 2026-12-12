# Claude Usage Bar by Claude

See your Claude Code plan limits in the VS Code status bar, without typing `/usage`.

[Website](https://tolgakurtulus.github.io/claude-usage-bar-by-claude/) · [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=tolgakurtulus.claude-usage-bar-by-claude) · [Open VSX (Cursor, VSCodium)](https://open-vsx.org/extension/tolgakurtulus/claude-usage-bar-by-claude) · [Report an issue](https://github.com/tolgakurtulus/claude-usage-bar-by-claude/issues)

![Claude Usage Bar by Claude demo: the 5-hour and weekly limits in the VS Code status bar, the hover with every limit and its reset time, yellow and red warnings, and the bar following an account switch](https://raw.githubusercontent.com/tolgakurtulus/claude-usage-bar-by-claude/main/docs/demo/demo.gif)

> **Unofficial.** This project is not affiliated with, endorsed by, or sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic, PBC.

```
5h 42% · 7d 18%
```

- **5h** is your current 5-hour session limit, **7d** your weekly limit.
- Hover for every limit window (all models, per-model limits such as Fable…) with a meter and the exact reset time.
- Click to refresh. It also refreshes every 3 minutes and when you come back to VS Code. All open VS Code windows share one request.
- Turns **yellow at 70%** and **red at 90%** (configurable).
- English and Turkish, following VS Code's display language.
- Follows the account you use: it reads `CLAUDE_CONFIG_DIR` from the Claude Code extension's `claudeCode.environmentVariables`, so it switches along with tools such as [Multiseat for Claude Code](https://github.com/tolgakurtulus/multiseat-for-claude-code).

## Requirements

- Claude Code signed in with a **Claude subscription** (Pro, Max, Team or Enterprise). API-key, Bedrock and Vertex logins have no plan limits to show.
- macOS (Keychain), Linux or Windows (`.credentials.json` in the Claude config folder).

## Install

Search for **Claude Usage Bar by Claude** in the Extensions view (`Cmd/Ctrl+Shift+X`), or run `ext install tolgakurtulus.claude-usage-bar-by-claude` from the quick-open (`Cmd/Ctrl+P`). Cursor and VSCodium install it from Open VSX.

## How it works, and what it touches

Please read this before installing. The extension uses your Claude Code login:

1. On each refresh it reads Claude Code's stored OAuth access token: the macOS Keychain entry `Claude Code-credentials` (with Claude Code's own suffix when `CLAUDE_CONFIG_DIR` is set), or `.credentials.json` on Linux and Windows. macOS may ask you once to allow this.
2. It sends that token **only** to `https://api.anthropic.com/api/oauth/usage`, the endpoint Claude Code itself uses for `/usage`, and shows the percentages it returns.

The token is kept in memory for that one request and is never written, logged, cached or sent anywhere else. Only the resulting percentages are stored, in the extension's own storage, so that other windows can reuse them. The extension **never refreshes** the token. If it has expired, it waits for Claude Code to refresh it, so it cannot sign Claude Code out. There is no telemetry. See [SECURITY.md](SECURITY.md).

> The usage endpoint is not a documented public API. A Claude Code update may change it. If that happens the status bar shows `Claude: ?` until the extension is updated.

## Settings

| Setting | Default | |
|---|---|---|
| `claudeUsageBar.configDir` | *(empty)* | Claude config folder to use. Empty follows `claudeCode.environmentVariables`, then `CLAUDE_CONFIG_DIR`, then `~/.claude`. |
| `claudeUsageBar.refreshIntervalSeconds` | `180` | Refresh interval (minimum 60). |
| `claudeUsageBar.warningThreshold` | `70` | Yellow from this percentage. |
| `claudeUsageBar.errorThreshold` | `90` | Red from this percentage. |

`configDir` and the refresh interval are read from your **user** settings only, so a workspace you open cannot redirect which login is used.

## Troubleshooting

Hover over `Claude: ?` to see the reason.

- **Could not read the login**: sign in to Claude Code first. If you use several Claude config folders, check `claudeUsageBar.configDir`.
- **Token expired / rejected (401)**: send any message in Claude Code; it refreshes the token, and the bar recovers on the next refresh.
- **Rate limited (429)**: the usage service limits how often a login may ask (likely shared with Claude Code's own `/usage`). The bar keeps the last values with a ⚠ icon and waits as long as the service asks (otherwise 10 minutes, then longer if it repeats). Clicking does not send a request while it waits; the hover shows the next attempt time.
- **Unexpected response**: the endpoint has probably changed. Please [open an issue](https://github.com/tolgakurtulus/claude-usage-bar-by-claude/issues).

## Development

```bash
npm ci --ignore-scripts
npm test          # unit tests (node --test)
npm run package   # builds the .vsix
```

Press `F5` in VS Code with this folder open to run it in an Extension Development Host.

## License

[Apache-2.0](LICENSE)
