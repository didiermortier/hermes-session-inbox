# Session Inbox for Hermes Desktop

One flat list of your sessions from **every** Hermes profile, as an **Inbox** tab beside Chats.

Hermes Desktop groups chats by agent. If you run several profiles (say `hermes`, `ops`, `dev`, `researcher`), finding "what needs me right now" means opening each one. This plugin puts all of them in one list, newest first, sorted into shelves:

| Shelf | What lands there |
|---|---|
| **Needs you** | a question or approval is waiting (orange dot, "Input" badge) |
| **Working** | a turn is running (blue dot) |
| **Done** | finished with activity you have not looked at yet (green dot, "Done" badge) |
| **Pinned** | sessions you pinned in Hermes |
| **Settled** | everything else, dimmed, folded on click, 25 at a time ("Show 25 more") |

Empty shelves are hidden. Each row shows the agent (coloured initial + name), the age, a status dot and the title. The header has mark-all-read, refresh, search and agent filter chips. Click a row to open that session.

It is **read-only**: it never writes to your sessions. The only write is pin/unpin, which uses Hermes' own pins.

## Install

Requires **Hermes Desktop 0.23.6 or newer** (the redesigned shell or the classic one).

1. Copy `plugin.js` to `~/.hermes/desktop-plugins/session-inbox/plugin.js` (the folder name must be `session-inbox`).

   ```sh
   mkdir -p ~/.hermes/desktop-plugins/session-inbox
   curl -fsSL https://raw.githubusercontent.com/didiermortier/hermes-session-inbox/main/plugin.js \
     -o ~/.hermes/desktop-plugins/session-inbox/plugin.js
   ```

2. In Hermes Desktop press **Cmd-K** and run **Reload desktop plugins** (it also hot-reloads on its own).
3. Open it with **Cmd-Shift-I**, or Cmd-K then **Open Inbox (all agents)**.

Turn it off in Settings -> Plugins. Remove it by deleting the folder.

## Where it shows up

The plugin adds a pane docked as a tab in the left Sessions zone, so you get **Chats | Inbox**.

- **Classic shell:** the tab strip should stay visible; click **Inbox**. (Tested in the redesigned shell only.)
- **Redesigned shell:** the shell hides the tab strip while Chats is in front. Use **Cmd-Shift-I** (toggles Inbox and Chats) or the palette command. Once Inbox is in front, the **Chats | Inbox** strip appears and you can click back.

Plugins cannot add a new section inside the Chats list itself (that list is core code with no slot for it), so a tab in the same zone is the closest fit.

## Not the same as the core Inbox

Hermes Desktop already has an **Inbox** on the left rail. That one collects **scheduled-job (cron) deliveries**. This plugin is a **session list** across all profiles. They do not share data or ids (plugin id `session-inbox`, pane `session-inbox:list`; no route, so no clash with the core `/inbox` route). Cron sessions do appear here, but only in Settled unless Hermes itself marks them unread: their results are announced by the core Inbox.

## Honest limits

Status is only shown when Hermes can actually tell. Nothing is guessed.

- **Needs you / Working** come from each profile's live session list (`session.active_list`), which covers sessions this desktop's gateway hosts (chats you run in the app).
- Sessions run by **other processes** (Kanban workers, CLI, messaging gateways) are not in that live list. For those, "Working" uses the backend's own `is_active` flag: not ended, and activity in the last 5 minutes. A pending question in such a session cannot be seen, so it never shows as "Needs you".
- **Done (unread):** when Hermes tracks read-state for a session, its own unread flag is used. For sessions Hermes never tracked, the plugin keeps its own read marks in plugin storage: activity after you installed the plugin, opened the row, left the session, or pressed mark-all-read counts as new.
- **Pin/unpin** goes through Hermes' own pins; for a profile whose sessions the app has not loaded yet the pin may land a moment later.
- No unsent-draft marker: the SDK does not expose drafts across profiles.
- Agent colours come from the SDK's `profileColor` (the default profile uses the theme accent); a colour you picked by hand in Hermes is not read.
- A profile that does not answer shows a quiet "name: unavailable" line; the rest still loads. The list refreshes on gateway events (debounced to 3 s) and every 15 s.

## Development

`plugin.js` is the whole plugin: one plain ES module, no build step, loaded uncompiled. It only imports `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`.

```sh
npm test        # node >= 22.15: pure logic tests with a stubbed SDK
npm run check   # syntax check
```

## Credits

Inspired by [V1rgul/hermes-plugin-t3sidebar](https://github.com/V1rgul/hermes-plugin-t3sidebar) (MIT), which brings a T3 Code style sidebar to Hermes for one profile at a time with a Python backend. No code was copied; this is a separate, smaller, read-only take across all profiles. Layout ideas from T3 Code's sidebar.

## Licence

MIT, see [LICENSE](LICENSE).
