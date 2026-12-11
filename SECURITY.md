# Security policy

Claude Usage Bar by Claude needs your Claude Code login to ask for your usage, so it is built to touch as little as possible and to be honest about what it touches.

## What it does with your credentials

1. **Reads one secret, read-only.** On each refresh it reads Claude Code's stored login: the macOS Keychain entry `Claude Code-credentials` (or `Claude Code-credentials-<hash>` for a custom `CLAUDE_CONFIG_DIR`), or `<config dir>/.credentials.json` on Linux and Windows. Only `claudeAiOauth.accessToken` and `claudeAiOauth.expiresAt` are used. The refresh token is ignored.
2. **Sends it to one host.** The access token goes only to `https://api.anthropic.com/api/oauth/usage` over HTTPS. The host and path are constants in the code and cannot be changed by settings.
3. **Never stores the token.** The token lives in memory for the duration of one request. It is never written to disk, logged, cached, shown in the UI, or included in error messages. A unit test checks that parse errors do not echo their input. So that several VS Code windows share one request, the extension's own global storage folder holds `usage-state.json` with the last usage percentages and reset times, the config folder they belong to, the time of the last attempt, the last error message and any rate-limit wait. Nothing else from the response is kept, and it holds no credentials.
4. **Never refreshes the token.** Refreshing would rotate Claude Code's refresh token and could sign it out. If the token has expired the extension shows a hint and waits for Claude Code.
5. **No shell strings.** The Keychain is read with `execFile('security', [...])`, an argument array with no shell.
6. **Workspace-proof.** The config folder and refresh interval are read from user (global) settings only. A workspace's settings cannot redirect which login is read.
7. **No telemetry, no runtime dependencies.** The only network request is the usage request above. The extension has zero runtime dependencies. GitHub Actions are pinned to commit SHAs.

## Known limits

- The usage endpoint is undocumented and may change without notice.
- Anyone who can run code as your user can already read the same Keychain entry or file. This extension does not change that.

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** on this repository (Security → Report a vulnerability). Do not open a public issue, and never include tokens or credential files in a report. We aim to acknowledge reports within 3 working days.
