# Changelog

## Unreleased

- **Renamed to Claude Usage Bar by Claude.** The extension ID is now `tolgakurtulus.claude-usage-bar-by-claude` and settings moved from `claudeUsageGauge.*` to `claudeUsageBar.*`. Your old user settings are copied over on first start.

- A 429 (too many requests) no longer replaces the bar with `Claude: ?`: the last values stay, marked with a warning icon, and the hover shows when the next attempt is.
- Honors the `Retry-After` header and backs off (10, 20, 40, then 60 minutes) on repeated 429s. Clicking during that wait no longer sends a request.
- All VS Code windows share one request and one wait, so opening more windows, reloading or switching focus no longer multiplies requests.
- Changing the warning/error thresholds re-renders without asking the service again.

## 0.1.0

- First release: 5-hour and weekly Claude Code limits in the status bar, a tooltip with every limit window and its reset time, click to refresh, and yellow/red thresholds.
- Follows `CLAUDE_CONFIG_DIR` from `claudeCode.environmentVariables`, so it switches accounts together with Multiseat for Claude Code.
- English and Turkish.
