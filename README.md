# Session Inbox

![Session Inbox: every session from every agent, in one inbox](assets/catalog/banner.png)

Every session from every Hermes agent, in one inbox. A plugin for [Hermes Desktop](https://hermes-agent.nousresearch.com).

| | |
|---|---|
| ![Ready for you on top](assets/catalog/02-ready.png) | ![Park a session until later](assets/catalog/03-later.png) |
| ![Act on several sessions at once](assets/catalog/04-select.png) | ![Filter by agent or project](assets/catalog/05-filter.png) |

*Screenshots: the plugin's own code, drawn with sample sessions.*

## What it is

Hermes Desktop groups chats by agent. If you run several profiles (say one for work, one for coding, one for research), finding "what needs me right now" means opening each one. Session Inbox puts all of them in one list, like the inbox of a mail app:

- **Ready for you** sits on top and is always open: pinned sessions, sessions whose reminder date has come, sessions with a question or an approval waiting, and finished ones.
- **Working, Scheduled, Earlier and Archived** are pinned to the foot of the panel. One folds open at a time, so the gap between the two parts stays big.
- Each row shows a status icon, the title, the age, the project folder and the agent's picture.
- **Archive, Later and Pin** are labelled buttons that share the row's width (46 px tall, no hover needed, so they work on a touch screen).
- **Later** parks a session until a date you choose. It comes back to the top when the date arrives.
- **Select** several sessions and Archive, Later or Pin them in one go.
- **Search** looks in every group, Archived too, and shows each match under the group it is in.
- **One filter line** under the search: agents and folders in one place, opened with a click.
- **Show or hide agents:** leave a profile out of the list.
- **New session** starts a chat in any folder with the agent you pick.
- **Folder pictures:** drop a `folder-icon.png` in a project folder, let the Inbox read that folder once, and the row shows it instead of two coloured letters.

It reads your sessions through the public Desktop plugin SDK. It writes only four things to Hermes: pin/unpin, new session, archive/unarchive, and marking a scheduled-job result read. Later dates and the Inbox's own notes are kept in the plugin's storage. Nothing is sent anywhere else, and there is no telemetry.

## Install

Needs **Hermes Desktop 0.23.6 or newer** (redesigned or classic shell).

The **Inbox** group shows Hermes' own Inbox for scheduled jobs, which is in Hermes 0.23.5 and newer, so nothing else needs installing. An agent running an older Hermes (on another machine, say) shows no Inbox items; the rest of the plugin works as usual.

**1. In the app.** Capabilities, Plugins, **Install from Git**, then enter `didiermortier/hermes-session-inbox`. Hermes shows what the repo ships and asks you to confirm.

**2. From a terminal.**

```sh
hermes plugins install didiermortier/hermes-session-inbox
```

**3. By link.** Paste this into your browser. GitHub does not make `hermes://` links clickable, so it is not a button here. Hermes opens, shows the same confirmation dialog, and installs nothing until you confirm.

```
hermes://plugin/install?repo=didiermortier/hermes-session-inbox&enable=1
```

Then switch the plugin on under Capabilities, Plugins (it installs switched off). Open it from the **Inbox** button on the left rail, with **Cmd-Shift-I**, or with Cmd-K and **Open Inbox (all agents)**.

Update with `hermes plugins update session-inbox`. Remove with `hermes plugins remove session-inbox`.

## Folder pictures

A project can show its own picture instead of the two coloured letters. Put a file named **`folder-icon.png`** in the project folder, then let the Inbox read that folder: **plus button**, **Project pictures...**, and pick the project folder or a folder that holds your projects (say `~/Projects`). One grant covers every project inside it. You can revoke it in Capabilities, Plugins. `.svg`, `.webp`, `.jpg`, `.jpeg` and `.gif` work too (png wins when several exist). The name can be `folder-icon`, `folder_icon`, `foldericon` or `folder icon`, in any case.

- The picture shows on the row (folder badge) and in the folder filter. No file: the coloured letters stay.
- If the folder itself has none, the plugin also looks in up to two parent folders. A worktree (`app/worktrees/<task>`) or a sub-repo (`app/src`) shows its project's picture. It stops at a folder called `Projects`, the home folder and the root.
- Folders inside a `Hermes/Agents` folder never get a picture, even if one is there.
- It reads the file through the plugin SDK's folder access (`ctx.files`), only inside the folders you granted, on this computer. The web app has no folder access, so it shows the coloured letters there. Square works best. A picture is shrunk to 96 px and kept in plugin storage; a SVG over 160 KB is ignored.
- It looks again every 10 minutes, so a new or changed icon shows up without a reload. Nothing is written to the folder.
- Tip for a git repo: add `folder-icon.*` to `.git/info/exclude` to keep it out of `git status`, or commit it to share it.

## The groups

| Group | What lands there |
|---|---|
| **Ready for you** | pinned sessions, sessions whose Later date has come (**Due**), sessions with a question or approval waiting (**Needs you**), and finished ones (**Done**). A Done session stays until **you** archive it. Opening it does not move it |
| **Inbox** | results of scheduled jobs that Hermes filed into its own Inbox, from every agent, newest first (see below) |
| **Working** | a turn is running, or the turn ended but its subagents or background jobs still run (the result is not in yet) |
| **Scheduled** | sessions you parked with **Later**, soonest first. Its header shows the next date |
| **Earlier** | older sessions that finished before the plugin started tracking Done (dimmed, 25 at a time) |
| **Archived** | sessions you archived here (25 at a time); they are archived in Hermes too |

Empty groups are hidden. Each row has two lines:

1. A small status icon, then the whole width for the title, then the age. The icon is a question mark (needs you), a spinner (working), a clock (scheduled), a bell (due), a check (done: filled while new, hollow once you opened it) or an orange pin (pinned; it takes the place of the check).
2. The folder (a coloured badge or its picture, and its name) on the left, and the agent's round picture on the right. Hover the picture for the agent's name. A working row whose turn ended also says what still runs, e.g. "3 subagents, 1 background".

The header has search, new session and refresh (the refresh icon spins until the list is back). Under it: the filter line (see below). Click a row to open that session.

### Inbox (scheduled-job results)

A scheduled job that delivers to `inbox` files its run into that agent's core Inbox. The plugin reads each agent's Inbox (`inbox.list`) and shows those runs under **Inbox**, right under Ready for you.

- The row: the job's area as a small coloured tag (the text before ` · ` in the job name, so `Personal · mail and reminders` shows **Personal** and **mail and reminders**), the time it came in, and the result's first line under it. A new result has a filled blue mail badge and a bold title; a read one a hollow badge.
- Opening it marks it read, in core's Inbox too (`inbox.read`), so the Desktop Inbox and other clients agree.
- Archive, Later and Pin work as on any row. **N read** in the header archives the read ones (it asks first). Archive is Hermes' own, so the result also leaves Chats and the phone.
- Archived in Chats or on the phone, it leaves Inbox here too. (Core's `inbox.list` still lists archived runs; the plugin leaves out any item the session list no longer has.)
- Reply in it and it is your chat: it leaves Inbox and follows the normal rules (Working, then Ready for you).
- Other cron runs (not filed into the Inbox) stay hidden.

## Search

- Type in **Search sessions** and the list becomes one list of every match, from every group: Ready for you, Inbox, Working, Scheduled, Earlier and Archived. Each group with a match gets a header with its icon and how many matched, so you see where each session is. Groups with no match are left out.
- A line on top says how many were found. If the agent or folder filter hides some matches, it says how many ("3 more outside the filter").
- Rows work as usual: open, Archive, Later, Pin, Unarchive, and **Select** (the checklist button on that line) picks among the matches. Earlier and Archived show 25 at a time.
- Search matches the title, the preview, the agent and the folder path. Archived sessions match on title, agent and folder.
- Clear the search and the usual two parts come back.

## Later (come back to this)

**Later** parks a session until a date. It is the same session and the same chat; Hermes does not know about it. Only this plugin remembers the date, in its own storage (the last 300).

- Offered on done, due and earlier rows. Not on sessions that are working or waiting for you.
- The Later sheet has: Later today (18:00, only before 17:00), Tomorrow, This weekend (Saturday 09:00), Next week (Monday 09:00), In a month, and **Pick date and time**. Times are local.
- A parked session sits under **Scheduled**. When its date comes it moves to **Ready for you** with a bell and "Due ...". The panel checks the clock every 15 seconds.
- **Back to me now** on a scheduled row makes it due at once. Archiving a parked session drops its date.
- Work in the session again (a new message more than a minute after you parked it) and its date goes away: no Due tag on a running session, and it does not come back as due when the turn ends. Only opening it does not count.
- **Clear reminder** on a due row (and in the right-click menu of a due or scheduled row) drops the date by hand. The session is a normal one again.
- Every Later shows a short message with **Undo**. A single Archive does too.

## Select several at once

- **Select** (the checklist button at the start of the **Ready for you** header, right above the rows) turns the search line into a select bar. Click it again to leave. Each row shows a round check; a click picks it (it does not open the session). **Shift-click** picks everything from the last pick to that row. **All** picks every row on screen (Ready for you, Inbox and the open bottom group, or every match shown while you search), **None** clears, **Done** or **Esc** leaves.
- **Shift-click, Cmd-click or Ctrl-click** a row also starts select mode, from anywhere. Shift-click right after clicking a row picks the range from that row. Right-click a row for **Select...** too.
- The select bar's buttons sit at the top: **Archive**, **Later**, **Pin** (or **Unpin** when every picked row is pinned). Each one skips the rows it cannot take (Archive and Later skip sessions that are working or waiting for you) and greys out when none are left. With only archived rows picked, the bar shows **Unarchive**.
- Each bulk action shows a short message with **Undo**, and leaves select mode.

## Filter line

- One line under the search shows what you filter on: "All agents and folders", "hermes, ops", "3 agents · Mar". The pictures of the agents you picked sit at its start.
- Click it to open the filter panel: every agent (most used in the last week first, with a small number for what waits on you) and every folder. Click to pick, click again to drop, **All** clears that half. **Done** or **Esc** closes it, the **x** next to the line clears the whole filter.
- Something waiting for you that the filter hides is counted on the line, so you never miss it.
- An agent on another machine is its own agent, named "profile · connection" (for example "hermes · faro"), even when its profile has the same name as one of yours.

## Show or hide agents

- **Show or hide agents...** at the foot of the filter panel opens a list of every profile. Click one to hide it from the Inbox, click again to show it.
- A hidden agent's sessions leave every group (Archived too) and the filter panel, and its folders leave the panel if no other agent uses them. Its errors are not shown either.
- Hermes is not changed: the sessions stay in your Chats list and the agent can still be picked for a **New session**. The last agent shown cannot be hidden.
- Remembered in plugin storage.

## Folders and new sessions

Every row shows a small folder tag next to the agent. The folder is the session's git repo root (so a worktree session counts under its project), else its working directory. Folders are shared by all agents, like projects in T3 Code.

- **Folders** in the filter panel filter the list by folder, newest first. They combine with the agents and search. The search also matches folder paths.
- **Plus button** in the header starts a new session: **1. choose a folder, 2. choose the agent.**
  - The folder list is every folder any agent has worked in, newest first, plus the ones you added.
  - **Add a folder...** opens the system folder picker in the desktop app (the plugin keeps only the path, not access to the folder). The web app has no system picker, so there you type the folder's path. Added folders with no sessions can be removed again with the bin icon.
  - The agent list puts the agent you used last in that folder on top ("last used here").
  - It calls Hermes' own `session.create` with the folder as the explicit working directory, then opens the new session like any other. The session appears in the list after you send the first message.
  - If that fails (for example an older Hermes), it opens a plain new chat for that agent and shows the error. Pick the folder in the composer then.
- Remembered in plugin storage: the folders you added, the last agent you started in each, the folder filter.

## Archiving (cleaning up)

Archive is Hermes' own archive: an archived session sits under **Archived** here and also leaves your Chats list and the phone. Nothing is deleted and **Unarchive** brings it back everywhere.

How it gets there: the Inbox marks the session at once, then calls Hermes' own `session.archive`. Desktop only accepts that call for a session the window has open. A single Archive is on the row you just clicked, which is open already, so it goes straight through. **Archive all**, **N done** and a bulk Archive open each session for a moment, archive it, and then open the chat you had on screen again. If Hermes refuses, the session stays archived in the Inbox only and a message says so. (The plugin SDK has no archive call for stored sessions yet. A Desktop that has `host.setPersistedSessionArchived`, proposed in NousResearch/hermes-agent#171810, is used first, and then nothing is opened.)

- Click a row to open it. The clicked row also shows labelled, finger-sized buttons under it, on one line across the row: **Archive**, **Later**, **Pin** / **Unpin**. A scheduled row adds **Back to me now** on its own line above them, a due row **Clear reminder**; archived rows show **Unarchive**. Only one row shows them at a time, and nothing needs hover, so it works on a touch screen. Right-click gives the same actions.
- A single click on Archive works on any session that is not running or waiting for you, even a pinned one or the one that is open. **Archive all** is stricter: it also skips pinned and the open session.
- **Archive N done** in the Ready for you header (the button reads "N done" with the archive icon, to fit next to Select) and **Archive all** in the Earlier header archive that whole group (respects the agent and folder filter and search). It asks first and says how many.
- Archived rows have an **Unarchive** button. Click an archived row to open it.
- Archive is not offered for sessions that are working or waiting for you.
- **Archived is archived everywhere.** Hermes does not un-archive a session when you work in it, so it stays under Archived until you Unarchive it, here, in Chats or on the phone. Un-archive it in Chats or on the phone and the Inbox lists it again.
- Sessions you archive in Hermes itself leave the Inbox, like they leave your Chats list. They are not listed under Archived here, since the plugin SDK cannot list archived sessions yet.
- Sessions archived here by 1.0.8 to 1.0.11 were marks in the Inbox only. **Unarchive** on them also un-archives them in Hermes, so it works whether or not they were archived there since.
- **Upgrading from 1.0.7 or older:** those versions archived in Hermes too. Such sessions stay under Archived. **Unarchive** un-archives them in Hermes with Hermes' own `session.archive` call; Desktop only accepts it for a session the window has open, so the Inbox opens the session first when it has to. If you un-archive one in Hermes yourself, the Inbox drops its record.

The plugin writes only these to Hermes: pin/unpin (Hermes' own pins), creating a new session (`session.create`), archive/unarchive (`session.archive`) and marking a core Inbox item read (`inbox.read`). Nothing else.

## Where it shows up

Two doors, same list:

- **Rail button** (inbox icon, tooltip "Inbox (all agents)"): opens the Inbox as a full page. It sits with the other plugin buttons below the divider on the redesigned rail, and in the nav list in the classic shell. Clicking a row opens that session.
- **Sessions tab** beside Chats: **Cmd-Shift-I** (or the palette command) toggles Inbox and Chats. In the redesigned shell the Chats zone never shows a tab strip (it is fixed in core, and the Settings -> Appearance -> Tab Strip option is classic-only). The tab strip only appears once Inbox is in front, where you can click back to Chats. So in the redesign this door is keyboard-only; the rail button is the visible one. In the classic shell the strip follows Settings -> Appearance -> Tab Strip.

Plugins cannot add a row inside the Chats list itself (Group chats, Agents, Pinned). That list is core code with no slot for it, so the rail button and the tab are the closest fit.

## Not the same as the core Inbox

Hermes Desktop already has an **Inbox** on the left rail. That one collects **scheduled-job (cron) deliveries**. This plugin is a **session list** across all profiles. They do not share ids (plugin id `session-inbox`, pane `session-inbox:list`; no route, so no clash with the core `/inbox` route). The core Inbox shows one agent at a time; this plugin lists the core Inbox items of every agent under its own **Inbox** group, and marks them read in core when you open them.

## Honest limits

Status is only shown when Hermes can actually tell. Nothing is guessed.

- **Needs you / Working** come from each profile's live session list (`session.active_list`), which covers sessions this desktop's gateway hosts (chats you run in the app).
- **Subagents and background jobs** come from `subagent.roster`, the same read Desktop uses for its "Subagents / Background" status. It covers work in this desktop's gateway. Subagents started by T3 Code or a CLI run are not in it, so such a session can show Done while its children still run. A long-running background process (a dev server) keeps its session under Working until it stops. Older Hermes versions without the call behave as before.
- Sessions run by **other processes** (T3 Code / ACP, CLI, messaging gateways) are not in that live list. For those, "Working" uses the agent's own heartbeat: while a turn runs, the session keeps an activity text and re-stamps it at least once a minute; when the turn ends the text is cleared. So "Working" = not ended, activity text present, stamp younger than 3 minutes. (The backend's `is_active` flag is not used: it only means "active in the last 5 minutes", so a turn that finished a minute ago still looked like it was running.) A turn that is silent for over 3 minutes, or a process that died mid-turn, reads as idle. A pending question in such a session cannot be seen, so it never shows as "Needs you".
- **Done (unread):** when Hermes tracks read-state for a session, its own unread flag is used. For sessions Hermes never tracked, the plugin keeps its own read marks in plugin storage: activity after you installed the plugin, opened the row, or left the session counts as new.
- **Archived lists only what you archived here** (see Archiving): the plugin remembers those sessions (title, agent, id; the last 500) in its own storage, because the plugin SDK cannot list archived sessions yet. They are archived in Hermes too, so they leave your Chats list. Sessions you archive in Hermes directly leave the Inbox but do not appear under Archived. If Hermes refuses an archive, the session stays archived here only and a message says so.
- **Done** starts from when you first ran this version: sessions that finished before that are under Earlier.
- **Pin/unpin** goes through Hermes' own pins; for a profile whose sessions the app has not loaded yet the pin may land a moment later.
- No unsent-draft marker: the SDK does not expose drafts across profiles.
- Agent colours come from the SDK's `profileColor` (the default profile uses the theme accent); a colour you picked by hand in Hermes is not read.
- A profile that does not answer shows a quiet "name: unavailable" line; the rest still loads. The list refreshes on gateway events (debounced to 3 s) and every 15 s.

## What it reads and writes

Everything the plugin does, so you can judge it before you install:

- **Reads** your session list (titles, previews, times, status) for every profile, and each profile's core Inbox items (job name, delivery time, first line of the result), through the Desktop plugin SDK. It reads nothing else about a session.
- **Writes to Hermes:** pin and unpin, start a new session, archive and unarchive (`session.archive`, opening the session first when Desktop needs it), and mark a core Inbox item read when you open it (`inbox.read`).
- **Reads files:** only the `folder-icon.*` picture in a project folder or its two parents, through the SDK's `ctx.files`, and only inside folders you granted with **Project pictures...**. The folder picker for a new session keeps only the path and gives its access back at once. Nothing is written to your folders.
- **Stores locally** (plugin storage): which sessions you marked read, pinned, archived or parked with Later, which agents you hid, and cached folder pictures.
- **No network** to any third party, no telemetry, no credentials, no shell commands, no background process, and no self-updater. Updates come only through `hermes plugins update`.
- **SDK only:** no raw Desktop bridge and no REST calls.

## Development

`desktop/plugin.js` is the whole plugin: one plain ES module, no build step, loaded uncompiled by the desktop app. It only imports `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`. `plugin.yaml` is the manifest.

```sh
npm test                      # node >= 22.15: pure logic tests with a stubbed SDK
npm run check                 # syntax check
hermes plugins validate .     # the same gate the plugin catalog uses
```

To work on it live, link the checkout into your plugins folder (`ln -s "$PWD" ~/.hermes/plugins/session-inbox`); the app hot-reloads `desktop/plugin.js` on every save.

`validate` passes.

## Not listed

These sessions never show in the Inbox, by `source`:

- `subagent`: children belong to their parent chat
- `kanban`: worker runs belong to the Kanban board
- `cron`: scheduled and routine runs, except those filed into the core Inbox (they show under **Inbox**)
- `oneshot`: `hermes -z` runs such as "say ok" pings and briefs between agents

Kanban task scratch folders (`~/.hermes/kanban/workspaces/t_xxxx`) never become folder chips or tags, and old archived records from those folders are not shown.

## Credits

Inspired by [V1rgul/hermes-plugin-t3sidebar](https://github.com/V1rgul/hermes-plugin-t3sidebar) (MIT), which brings a T3 Code style sidebar to Hermes for one profile at a time with a Python backend. No code was copied; this is a separate, smaller take across all profiles. Layout ideas from T3 Code's sidebar.

## Licence

MIT, see [LICENSE](LICENSE).
