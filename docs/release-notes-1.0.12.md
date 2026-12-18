# Session Inbox 1.0.12

Everything since 1.0.1 (versions 1.0.2 to 1.0.12). Needs Hermes Desktop 0.23.6 or newer, as before.

Update with `hermes plugins update session-inbox`, then Cmd-K, **Reload desktop plugins**.

## Scheduled-job results in an Inbox group

- A new **Inbox** group sits right under Ready for you. It shows the results of scheduled jobs that Hermes filed into its own Inbox, from every agent, newest first.
- Each row shows the job's area as a small tag, the time it came in and the result's first line, without Markdown marks.
- A new result has a filled blue mail badge. Opening it marks it read in Hermes too, so the Desktop Inbox agrees.
- **N read** in the header archives the read results (it asks first).
- Reply in a result and it becomes a normal chat: it leaves Inbox and moves to Working, then Ready for you.
- An agent on an older Hermes shows no Inbox items. The rest works as usual.

## Archive is in sync with Hermes

- Archive here archives in Hermes too. The session leaves Chats and the phone, and **Unarchive** brings it back everywhere.
- Archive in Chats or on the phone and the session leaves the Inbox too.
- A single Archive goes straight through. **Archive all**, **N done** and a bulk Archive open each session for a moment, then return to the chat you had open.
- If Hermes refuses, the session stays archived here only and a message says so.
- On a Desktop that has `host.setPersistedSessionArchived` (proposed upstream), nothing is opened at all.

## Search in every group

- Search looks in Ready for you, Inbox, Working, Scheduled, Earlier and Archived.
- Each match shows under the group it is in, with the group's icon and a count.
- A line on top says how many were found, and how many more the filter hides.

## Select several at once

- **Select** (the checklist button in the Ready for you header) picks rows instead of opening them.
- Shift-click picks a range. Cmd-click, Ctrl-click or Shift-click on a row also starts select mode. **All**, **None** and **Esc** work as expected.
- Archive, Later or Pin (or Unpin) all picked rows in one go. Rows an action cannot take are skipped.
- Every bulk action has **Undo**.

## Filter and agents

- One filter line under the search, for agents and folders. Click it to open the panel. Agents used most this week come first.
- Something waiting for you that the filter hides is counted on the line.
- **Show or hide agents:** leave a profile out of the Inbox. Hermes is not changed.
- An agent on another machine is its own agent ("hermes · faro"), even when its profile name matches one of yours.

## Status you can trust

- A session whose subagents or background jobs still run stays under **Working**, not Done. The row says what still runs, for example "3 subagents, 1 background".
- Done rows show a filled check while new and a hollow check once opened.
- A pinned row shows the orange pin instead of the check.

## Later

- Working in a session again clears its Later date. A running session no longer shows Due or comes back as due when the turn ends.
- **Clear reminder** on due rows, and in the right-click menu, drops the date by hand.

## Look and layout

- New logo: a letter through a door slot. New catalog banner and six screenshots; the README opens with them.
- The filter fits the narrowest sidebar (262 px).
- Archive, Later and Pin are labelled tiles that share the row's width. No hover needed, so they work on a touch screen.
- **N done** in the Ready for you header archives the finished sessions (it asks first).
- The refresh button spins until the list is back.

## Safer for the catalog

- The plugin now uses only the public Desktop plugin SDK. No raw Desktop bridge and no REST calls. A test keeps it that way.
- Folder pictures (`folder-icon.png`) are read through the SDK's folder access, only inside folders you grant with **Project pictures...**. The web app shows the coloured letters.

## Removed

- **Mark all read** (1.0.2).

## Upgrading

- **From 1.0.8 to 1.0.11:** Archive was a mark in the Inbox only. Those sessions are still in Chats. **Unarchive** on them now also un-archives them in Hermes, so it works either way.
- **From 1.0.7 or older:** those versions archived in Hermes. Such sessions stay under Archived, and **Unarchive** still works on them.

## Version by version

| Version | What changed |
|---|---|
| 1.0.2 | Filter fits a 262 px sidebar, row buttons share the width, refresh spins, mark-all-read dropped |
| 1.0.3 | Filled check while new, hollow once opened |
| 1.0.4 | Pinned rows show the pin instead of the check |
| 1.0.5 | Working again clears a Later date; Clear reminder |
| 1.0.6 | Subagents or background jobs running keep a session under Working |
| 1.0.7 | Replying in an archived session brings it back |
| 1.0.8 | SDK only; archive becomes an Inbox mark; folder pictures through granted folders |
| 1.0.9 | Select several; one filter line; show or hide agents; remote agents kept apart |
| 1.0.10 | New logo, banner and screenshots (no code change) |
| 1.0.11 | Search in every group |
| 1.0.12 | Inbox group for scheduled-job results; archive in sync with Hermes |
