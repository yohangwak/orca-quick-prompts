<p align="center">
  <img src="images/icon.png" alt="Quick Prompts icon" width="84" height="84" />
</p>

<h1 align="center">Quick Prompts for Orca</h1>

<p align="center">
  Save reusable prompts, slash commands, and terminal commands in drag-and-drop folders, pin up to 8 fixed slots to Orca's bottom status bar, and send to <strong>Native Chat</strong> or <strong>Terminals</strong> in one click or keyboard shortcut.
</p>

<p align="center">
  <a href="https://orca.dev/plugins/yohangwak.quick-prompts?catalog=community"><strong>Open in Orca</strong></a>
  &nbsp;·&nbsp;
  <a href="#visual-tour">Visual Tour</a>
  &nbsp;·&nbsp;
  <a href="#default-shortcuts">Shortcuts</a>
  &nbsp;·&nbsp;
  <a href="#permissions--privacy">Privacy</a>
</p>

<p align="center">
  <img src="images/cover.png" alt="Quick Prompts sidebar panel with drag-and-drop folder tiles, pinned bottom status bar buttons, and one-click prompt sending in Orca" />
</p>

---

## Why Quick Prompts?

When you work across multiple Orca workspaces, Native Chats, and terminals, you end up retyping the same approval prompts, `/compact` commands, review instructions, and git scripts dozens of times a day.

**Quick Prompts** keeps them right inside Orca—100% locally, with zero network requests—so you can trigger any prompt in one click or shortcut without disturbing your current draft or losing track of which tab receives it.

---

## Visual Tour

### 1. Smart Tab Targeting, Append & Steer Modes

![Smart tab targeting with numbered chips, Append and Steer toggles](images/screenshot-1-chat-targets.png)

- **Numbered Target Chips & Shortcuts**: When a workspace has multiple open sessions, pick any Native Chat (Claude, Antigravity, Codex, Grok, etc.) or terminal in one click or via `⌥⌘1–8` (`Ctrl+Alt+1–8`). Your choice is remembered per workspace.
- **Smart Single-Chat Auto-Select**: When a workspace has plain shell terminals plus a single Native Chat, Quick Prompts automatically targets that chat with zero extra clicks.
- **Append & Steer Modes**: Toggle **Append** (or press `Shift+Click` / `⌥⇧⌘1–8`) to combine a snippet with an in-progress draft, or toggle **Steer** to pass `--now` into a running Native Chat turn.
- **Local & Paired Remote Hosts**: Works across local workspaces and workspaces hosted on paired Orca machines.

---

### 2. Bottom Status Bar Pins & Fixed Slots 1–8

![Bottom status bar pins with fixed slots 1 through 8](images/screenshot-2-statusbar-pins.png)

- **Always One Click Away**: Pin up to 8 snippets to Orca's bottom status bar so your most frequent commands stay reachable even when the sidebar is closed or another tab like Files is open.
- **Fixed Slot Numbers**: Unpinning slot 4 never shifts slot 5—assign any snippet directly to slot 1–8 and keep your `⌃⇧1–8` (`Ctrl+Shift+1–8`) muscle memory intact.
- **Optional Bar Visibility**: Hide the bottom status bar buttons in Settings while keeping all pin shortcuts active.

---

### 3. Terminal Send/Insert, Live Variables & 2-Click Safety Guard

![Terminal workflow with template variables and 2-click misclick guard](images/screenshot-3-terminal-variables.png)

- **Send or Prefill**: Execute terminal commands immediately (**Send**) or insert them into the prompt without pressing Enter (**Insert**) so you can review or edit first.
- **Template Variables**: Automatically expand `{{branch}}`, `{{workspace}}`, and `{{clipboard}}` at send time.
- **Global & Project Scopes**: Share universal snippets everywhere and scope project-specific scripts to their repository.
- **Misclick Guard**: Require a 2-click confirmation on high-impact or destructive commands.

---

### 4. Clean 4-Tab Settings, Multi-Machine JSON Sync & 11 Languages

![4-tab Settings modal, fixed slot snippet editor, JSON sync, and 11 UI languages](images/screenshot-4-settings-sync.png)

- **4-Tab Settings Modal**: Organize **General**, **Folders** (drag-and-drop reordering right in the sidebar or settings), **Shortcuts** (clean 2-column reference), and **Sync** without endless scrolling.
- **Multi-Machine Sync & Backup**: Point to a shared JSON file path (iCloud Drive, Dropbox, dotfiles, etc.) for automatic cross-machine sync, or export/import JSON anytime.
- **11 UI Languages**: Automatically follows Orca's interface language (`EN`, `한국어`, `日本語`, `简体中文`, `繁體中文`, `ES`, `FR`, `DE`, `PT`, `RU`, `TR`).

---

### 5. Native Dark & Light Orca Themes

![Quick Prompts in Orca Light mode](images/screenshot-5-light-mode.png)

- Built directly on Orca's `--orca-*` design tokens so tiles, numbered target chips, badges, status bar pins, and modals feel native in both Dark and Light modes.

---

## Default Shortcuts

Every shortcut is designed for zero cross-OS conflicts out of the box and can be customized anytime in **Orca Settings (`⌘,` / `Ctrl+,`) → Shortcuts → Plugins → Quick Prompts**. Quick Prompts reads your custom bindings and updates its in-panel labels automatically.

| Command | macOS | Windows / Linux |
| --- | --- | --- |
| Toggle Quick Prompts sidebar | `⌥⌘Y` | `Ctrl+Alt+Y` |
| Run pinned slot 1–8 | `⌃⇧1` – `⌃⇧8` | `Ctrl+Shift+1` – `Ctrl+Shift+8` |
| Select send target 1–8 | `⌥⌘1` – `⌥⌘8` | `Ctrl+Alt+1` – `Ctrl+Alt+8` |
| Previous / Next send target | `⌥⌘,` / `⌥⌘.` | `Ctrl+Alt+,` / `Ctrl+Alt+.` |
| Append / Insert pinned slot 1–8 | `⌥⇧⌘1` – `⌥⇧⌘8` | `Ctrl+Alt+Shift+1` – `Ctrl+Alt+Shift+8` |

> Tip: On European Windows/Linux layouts where `AltGr` maps to `Ctrl+Alt`, rebind any shortcut in **Orca Settings → Shortcuts → Plugins → Quick Prompts**.

---

## Permissions & Privacy

Quick Prompts runs **100% locally** with **zero network requests, analytics, or telemetry**.

| Capability | Why it is needed |
| --- | --- |
| `workspace:read` | Read the active workspace name, git branch, and open terminals for target detection and `{{branch}}` / `{{workspace}}` variables. |
| `workspace:write` | Toggle the right sidebar when triggering the sidebar shortcut (`sidebar.right.toggle`). |
| `agent:read` | Detect open Native Chat and agent sessions in the active workspace and refresh on status changes. |
| `terminal:send` | Send or insert snippets into the active workspace's terminal. |
| `storage:own` | Store your folders, snippets, fixed pin slots, and per-workspace target choices inside the plugin's own storage. |
| `settings:own` | Read and persist plugin settings (sync file path, Steer/Append modes, status bar pin visibility, multi-tab behavior). |
| `notifications:show` | Display status or multi-tab notices when triggered from the bottom status bar or a shortcut while the panel is closed. |

---

## Requirements

- Orca Desktop `>= 1.4.304` (macOS, Windows, and Linux supported)

## Roadmap & Upstream Orca APIs

- **Automatic Focused-Tab Detection** ([stablyai/orca#55425](https://github.com/stablyai/orca/issues/55425) / [stablyai/orca#56974](https://github.com/stablyai/orca/pull/56974)): Once Orca exposes which tab currently has focus inside a multi-tab workspace, Quick Prompts will send straight to the active tab without manual selection.
- **Native Chat Draft Insertion API** ([stablyai/orca#57378](https://github.com/stablyai/orca/issues/57378)): Today, Append mode inserts directly into terminals and copies to clipboard (`⌘V`) for Native Chat so your existing draft is never overwritten. Once Orca adds a non-sending draft-insert API, Native Chat Append will insert directly too.

---

## Feedback & Contributing

Bug reports, feature requests, and pull requests are welcome on [GitHub Issues](https://github.com/yohangwak/orca-quick-prompts/issues).

## License

[MIT](LICENSE)
