# Session Inbox for Hermes Desktop

One flat list of your sessions from **every** Hermes profile. Open it from a button on the left rail, or as an **Inbox** tab beside Chats.

Hermes Desktop groups chats by agent. If you run several profiles (say `hermes`, `ops`, `dev`, `researcher`), finding "what needs me right now" means opening each one. This plugin puts all of them in one list, newest first, sorted into shelves:

| Shelf | What lands there |
|---|---|
| **Needs you** | a question or approval is waiting (orange dot, "Input" badge) |
| **Done** | finished, and stays here until **you** archive it. Opening it does not move it. Unread ones have a green dot and a "Done" badge |
| **Working** | a turn is running (blue dot) |
| **Pinned** | sessions you pinned in Hermes |
| **Earlier** | older sessions that finished before the plugin started tracking Done (dimmed, folded on click, 25 at a time) |
| **Archived** | sessions you archived from here (folded, 25 at a time) |

Empty shelves are hidden. Each row is two lines: status dot, title, badge and age; under it the agent (coloured initial + name) and the folder. The header has mark-all-read, refresh, search and agent and folder filter chips. Click a row to open that session.

## Folders and new sessions

Every row shows a small folder tag next to the agent. The folder is the session's git repo root (so a worktree session counts under its project), else its working directory. Folders are shared by all agents, like projects in T3 Code.

- **Folder chips** under the agent chips filter the list by folder. They sit under the agent chips and wrap onto new lines when the pane is narrow (nothing is cut off). The eight most recent show, plus any you picked; the rest are behind "+N more". They combine with the agent chips and search. The search also matches folder paths.
- **Plus button** in the header starts a new session: **1. choose a folder, 2. choose the agent.**
  - The folder list is every folder any agent has worked in, newest first, plus the ones you added.
  - **Add a folder...** opens the system folder picker in the desktop app (the plugin keeps only the path, not access to the folder). The web app has no system picker, so there it opens a small folder browser in the panel: it lists sub-folders through the Hermes backend (`/api/fs/list`, on the machine that runs the agent), starts next to your newest folder, and has **Up** and **Use this folder**. Hidden folders are left out. Added folders with no sessions can be removed again with the bin icon.
  - The agent list puts the agent you used last in that folder on top ("last used here").
  - It calls Hermes' own `session.create` with the folder as the explicit working directory, then opens the new session like any other. The session appears in the list after you send the first message.
  - If that fails (for example an older Hermes), it opens a plain new chat for that agent and shows the error. Pick the folder in the composer then.
- Remembered in plugin storage: the folders you added, the last agent you started in each, the folder filter.

## Archiving (cleaning up)

Archive is Hermes' own archive. An archived session leaves your Chats list and sits under **Archived** here. Nothing is deleted: messages are kept and **Unarchive** brings it back.

- Click a row to open it. The clicked row also shows two labelled, finger-sized buttons under it: **Pin** / **Unpin** and **Archive** (**Unarchive** on archived rows). Only one row shows them at a time, and nothing needs hover, so it works on a touch screen. Right-click gives the same actions.
- A single click on Archive works on any session that is not running or waiting for you, even a pinned one or the one that is open. **Archive all** is stricter: it also skips pinned and the open session.
- **Archive all** on the Done or Earlier shelf header archives that whole shelf (respects the agent and folder chips and search). It asks first and says how many.
- Archived rows have an **Unarchive** button. Click an archived row to open it.
- Archive is not offered for sessions that are working or waiting for you.
- If you unarchive a session in Hermes yourself, the plugin notices after about 20 seconds and drops its record.
- How it archives: the same two calls Desktop's own sidebar makes over REST (read the session's revision, then PATCH `archived`). The `session.archive` RPC does not work from a plugin: Desktop only allows it for sessions this window has open.

The plugin writes only these to Hermes: pin/unpin (Hermes' own pins), archive/unarchive (Desktop's REST session PATCH) and creating a new session (`session.create`). Nothing else.

## Install

Requires **Hermes Desktop 0.23.6 or newer** (the redesigned shell or the classic one).

1. Copy `plugin.js` to `~/.hermes/desktop-plugins/session-inbox/plugin.js` (the folder name must be `session-inbox`).

   ```sh
   mkdir -p ~/.hermes/desktop-plugins/session-inbox
   curl -fsSL https://raw.githubusercontent.com/didiermortier/hermes-session-inbox/main/plugin.js \
     -o ~/.hermes/desktop-plugins/session-inbox/plugin.js
   ```

2. In Hermes Desktop press **Cmd-K** and run **Reload desktop plugins** (it also hot-reloads on its own).
3. Click the **Inbox** button on the left rail, or press **Cmd-Shift-I**, or Cmd-K then **Open Inbox (all agents)**.

Turn it off in Settings -> Plugins. Remove it by deleting the folder.

## Where it shows up

Two doors, same list:

- **Rail button** (inbox icon, tooltip "Inbox (all agents)"): opens the Inbox as a full page. It sits with the other plugin buttons below the divider on the redesigned rail, and in the nav list in the classic shell. Clicking a row opens that session.
- **Sessions tab** beside Chats: **Cmd-Shift-I** (or the palette command) toggles Inbox and Chats. In the redesigned shell the Chats zone never shows a tab strip (it is fixed in core, and the Settings -> Appearance -> Tab Strip option is classic-only). The tab strip only appears once Inbox is in front, where you can click back to Chats. So in the redesign this door is keyboard-only; the rail button is the visible one. In the classic shell the strip follows Settings -> Appearance -> Tab Strip.

Plugins cannot add a row inside the Chats list itself (Group chats, Agents, Pinned). That list is core code with no slot for it, so the rail button and the tab are the closest fit.

## Not the same as the core Inbox

Hermes Desktop already has an **Inbox** on the left rail. That one collects **scheduled-job (cron) deliveries**. This plugin is a **session list** across all profiles. They do not share data or ids (plugin id `session-inbox`, pane `session-inbox:list`; no route, so no clash with the core `/inbox` route). Cron sessions do not appear here: their results are announced by the core Inbox.

## Honest limits

Status is only shown when Hermes can actually tell. Nothing is guessed.

- **Needs you / Working** come from each profile's live session list (`session.active_list`), which covers sessions this desktop's gateway hosts (chats you run in the app).
- Sessions run by **other processes** (T3 Code / ACP, CLI, messaging gateways) are not in that live list. For those, "Working" uses the agent's own heartbeat: while a turn runs, the session keeps an activity text and re-stamps it at least once a minute; when the turn ends the text is cleared. So "Working" = not ended, activity text present, stamp younger than 3 minutes. (The backend's `is_active` flag is not used: it only means "active in the last 5 minutes", so a turn that finished a minute ago still looked like it was running.) A turn that is silent for over 3 minutes, or a process that died mid-turn, reads as idle. A pending question in such a session cannot be seen, so it never shows as "Needs you".
- **Done (unread):** when Hermes tracks read-state for a session, its own unread flag is used. For sessions Hermes never tracked, the plugin keeps its own read marks in plugin storage: activity after you installed the plugin, opened the row, left the session, or pressed mark-all-read counts as new.
- **Archived list:** Hermes does not let plugins list archived sessions, so the plugin remembers what you archived here (title, agent, id; the last 500) in its own storage. Sessions you archive in Hermes directly do not appear under Settled.
- **Done** starts from when you first ran this version: sessions that finished before that are under Earlier.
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

## Not listed

These sessions never show in the Inbox, by `source`:

- `subagent`: children belong to their parent chat
- `kanban`: worker runs belong to the Kanban board
- `cron`: scheduled and routine runs; the core Inbox announces their results
- `oneshot`: `hermes -z` runs such as "say ok" pings and briefs between agents

Kanban task scratch folders (`~/.hermes/kanban/workspaces/t_xxxx`) never become folder chips or tags, and old archived records from those folders are not shown.

## Credits

Inspired by [V1rgul/hermes-plugin-t3sidebar](https://github.com/V1rgul/hermes-plugin-t3sidebar) (MIT), which brings a T3 Code style sidebar to Hermes for one profile at a time with a Python backend. No code was copied; this is a separate, smaller take across all profiles. Layout ideas from T3 Code's sidebar.

## Licence

MIT, see [LICENSE](LICENSE).
