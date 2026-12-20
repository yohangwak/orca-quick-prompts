# Quick Prompts — Agent Guidelines

Standalone Orca community plugin (`yohangwak.quick-prompts`, manifest v2, `trusted-worker`, 100% local, zero network requests).

## Manifest & Update Approval Boundary

Orca's updater checks `capabilities`, `execution`, and authority-bearing `contributes` entries (`settings`, `commands`, `keybindings`, `panels`, `statusBarItems`, `hooks`, `events`, `customEditors`, `mcpServers`). Adding a new entry to any of these triggers `pluginUpdateGrowsAccess`, blocking silent auto-updates and prompting every existing user with **Approve & update** (adding even one new key under `contributes.settings` shows `+ A settings page`).

- **Prefer plugin `storage` over `contributes.settings`**: For normal UI/UX preferences, store them in plugin storage (`src/store.mjs`) and expose them in the plugin's own Settings modal (`panel.html` / `panel.js`). Add a key to `orca-plugin.json` → `contributes.settings` **only** when it genuinely must appear in Orca's native **Settings → Plugins → Quick Prompts** page.
- **Display-only edits are safe**: Updating `title`, `description`, `enumLabels`, or `placeholder` on an existing `contributes.settings` entry does not trigger re-approval.
- **Keep permissions minimal**: Do not add `capabilities` or change `execution` unless strictly required.

## Localization (`locales.js`)

- Keep all **11 locales** (`en`, `ko`, `ja`, `zh-CN`, `zh-TW`, `es`, `fr`, `de`, `pt-BR`, `ru`, `tr`) in sync whenever adding or changing user-facing strings.
- Preserve interpolation placeholders (e.g. `{link}`, `{count}`, `{shortcut}`) identically across every locale.

## Validation Before Commit

Run all of the following before pushing code changes:

```bash
node --check main.mjs panel.js locales.js src/store.mjs src/i18n.mjs src/keybindings.mjs src/worker-cli.mjs
orca plugin validate . --json
```

- Confirm `orca plugin validate . --json` returns `"valid": true` with zero errors.
- For UI changes, verify rendered layout in headless Chromium with `ORCA_BACKGROUND_LAUNCH=1` (never steal desktop focus).

## Release Workflow

- `.github/workflows/release.yml` runs on pushes to `main` that modify `orca-plugin.json` or `.github/workflows/release.yml`, and automatically creates tag `v<version>` + a GitHub Release if the tag does not yet exist.
- Docs-only commits (`README.md`, `AGENTS.md`, etc.) do not trigger a release. Bump `"version"` in `orca-plugin.json` only when shipping a new release.
