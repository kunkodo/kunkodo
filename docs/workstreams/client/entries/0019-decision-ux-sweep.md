---
id: 01a28c3c-901c-7e47-820b-63d71a6be57d
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-19T02:58:29Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 179
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0015-decision-app-shell.md
  - docs/workstreams/client/entries/0016-decision-the-chat.md
  - packages/ui/src/AppMemory.tsx
  - packages/ui/src/lib/memory.ts
  - packages/ui/src/lib/navigation.ts
  - packages/ui/src/pages/NewSessionPage.tsx
  - packages/ui/src/pages/SettingsPage.tsx
  - packages/ui/src/components/session/Composer.tsx
  - apps/agent-manager/src/SessionManager.ts
  - apps/desktop/src/main/index.ts
---

## Choice

What a polish sweep of every screen settled, after two UX reviews and three
rounds of fixes and review. Amends 0015 where noted.

- **Unavailable agents cannot be chosen.** New Session shows every agent, but
  one that is missing, too old or logged out is disabled, with the reason and a
  "Check again" button, and Start is blocked. The form preselects once,
  preferring an agent known to be ready. After that only the engineer changes
  the agent: one that becomes unavailable stays chosen, shown disabled, with
  Start blocked and the reason. Status is checked again when the window gets
  focus (only agents that are unready or whose check failed), and creating a
  session checks afresh. A refusal from the Agent Manager joins a check already
  under way rather than starting another.
- **The Agent Manager keeps only a status that lets the agent start** (amends
  0015's 30 seconds for every answer). A missing, too-old or logged-out answer
  is checked again on every read, so "Check again" sees the engineer's fix.
- **A session is "missing" only on `SessionNotFound`** (amends 0015's five
  seconds of loading). Until the Agent Manager says so, a session not yet in the
  list shows as loading, and a failed lookup shows its error with a Retry that
  keeps focus and is disabled while offline.
- **A session's model is fixed at its agent's first start.** Both drivers store
  the model the agent reports then, and a restarted agent process gets it back.
  In the header, choosing the model labelled "Default" sets that model's id, so
  a later change of the engineer's default does not change a running session's
  model.
- **Default model labels.** "Default (GPT-5.5 Codex)" where the agent names its
  default; "Default (your settings)" where it does not, as Claude Code, beside
  Claude's own "Default (recommended)". The label is short enough for the
  smallest window; the option's description names the agent.
- **"Prompt" is the one noun** for what the engineer sends a session, in every
  label and message.
- **The window is at least 720×520,** the smallest size at which every screen
  was checked.
- **What the page is doing survives navigation, in memory.** A pending prompt, a
  pending settings save and the answers begun for a question are kept in an
  app-wide memory, keyed by the prompt's idempotency key, the save's token or
  the question's request. Leaving and coming back shows "Sending…", "Saving…" or
  a failure with Retry; Retry sends the same text under the same key; a reply
  applies only if its key or token is still the current one. A prompt that was
  sent but not confirmed says so, also after leaving and coming back.
- **Memory is forgotten only on what is known.** A question's answers go when
  the transcript shows that request resolved; everything of a session goes when
  it closes. Nothing is inferred from the session list's counts.
- **Late replies yield to the engineer.** After Start, the page goes to the new
  session only if the form is still open and no navigation has begun since the
  submit. A settings save cancels reads of the defaults before and after it, and
  its reply becomes the cached defaults.

- **Start and Retry in the connection notice.** "Start Agent Manager" shows when
  the Agent Manager is stopped or failed and the host can start it: the desktop
  page asks the main process over one argument-free IPC call, which only the
  app's page may make, and which runs the menu's own start. A host that cannot
  start it, such as Storybook or a future web or phone client, shows no Start.
  "Retry now" shows when the connection dropped or could not be proven: the
  client's socket retries on Effect's own backoff, and Retry cuts the current
  wait short. Nothing is offered while starting or connecting.

- **The sidebar's connection row is one line with one phrase,** chosen with the
  same precedence as the connection notice, so the two cannot disagree:
  "Connected" with the version, "Starting…", "Updating…", "Stopping…",
  "Reconnecting…", "Cannot connect", "Agent Manager stopped", "Agent Manager
  failed" and the like. The session list is named only while the connection is
  live. Explanations, problem text and actions are only in the notice. The row's
  phrase is the one live region; the notice's outcome of Start or Retry has its
  own.
- **Every row phrase keeps room at the sidebar's narrowest (200px) on both macOS
  and Linux.** Linux's Chromium rounds each Geist glyph's advance to a whole
  pixel, so a phrase is up to about 6px wider there: "Agent Manager not running"
  fit the 150px phrase box exactly on macOS and was cut short on Linux. The
  longest phrases are now "Session list not updating" and "Agent Manager
  stopped" (138 and 137px on Linux). The verbs take the short "Starting…" form,
  with "the Agent Manager" said to a screen reader and in the tooltip. A story
  renders every phrase at 200px, and its test asks each for 8px to spare, so a
  phrase too long for Linux fails on macOS as well.
- **Hovering or focusing the row shows its whole line in a tooltip,** the phrase
  with any detail cut short and why (Base UI's Tooltip, through shadcn). It
  replaces the native `title`, which was slow and never shown to the keyboard.
  The row is the focusable trigger, rendered as a plain element so that the live
  region is not inside a control. The tooltip is for sight only: it is no live
  region and nothing points to it, so nothing is announced twice.

## Options rejected

- **Falling back to another agent** when the chosen one becomes unavailable
  (round 1), or until the engineer touched the form (round 2). Each version let
  a status read change the agent under the engineer, and reviews found a new way
  for it to happen each round. A disabled choice with the reason says what is
  wrong without acting for the engineer.
- **Forgetting question answers when the list's count of waiting questions falls
  to zero** (round 2). The list can lag the transcript: a late zero for an older
  question erased answers to a newer one. Stale answers kept in memory until the
  session closes cost little.
- **Leaving a session's model unset to mean "the default".** A running session
  would change model when the engineer's default changed, and the agent reports
  its model at first start anyway. Unsetting a model is not possible today
  either: `SetSessionConfig` takes a non-empty value.
- **Keeping every status answer for 30 seconds,** as 0015 did. It made "Check
  again" return the old answer for up to 30 seconds after the engineer had
  logged in.
- **Showing "missing" after five seconds,** as 0015 did. A slow Agent Manager
  made a real session look deleted.
- **Reconnecting by rebuilding the client layer.** It would drop the feeds'
  state and resubscribe everything; cutting the backoff's wait short reuses
  Effect's reconnect loop as it is.
- **A second way to start the Agent Manager for the page.** The menu's start
  already reports its outcome in the status the page shows; one path keeps them
  the same.
- **A connection row that shows the connection, the session list and the Agent
  Manager at once,** as before. In the sidebar's width it wrapped to up to seven
  lines, said "reconnecting" twice, repeated the notice's problem text, and
  announced several times for one change.
- **Keeping pending work in component state.** It was lost on leaving the page,
  so returning offered to send a prompt twice or erased a choice made since.

## Rationale

The reviews found the same shape of bug again and again: the page guessing from
data that can be late, or acting for the engineer on a late reply. Each round's
patches added rules that the next review broke, so round 3 replaced them with
rules that need no guessing: act only on what is known, key every pending
action, and let the engineer's own choices win. What the sweep did not fix is in
`workstream.md`'s backlog.
