---
id: 01a28240-97f9-7360-af12-1d96ac19781f
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-17T04:26:41Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 8
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0001-decision-epic-2-scope.md
  - docs/workstreams/client/entries/0003-decision-ui-stack.md
  - docs/workstreams/client/entries/0009-decision-modes-models-and-default-mode.md
  - packages/ui/README.md
---

## Choice

How `packages/ui` builds the shell around the chat (0001).

- **Routes** with TanStack Router 1.171.0, declared in code, on hash history:
  home, projects, a project's new session, a session, settings. TanStack Query
  5.108.7 serves the one-off calls (repo-scaffolding 0022); everything is asked
  again when the connection comes back. Each agent's status is read by the shell
  itself, for the warning that an agent cannot start sessions; options and
  defaults are prefetched only on entering the new-session and settings pages.
- **The sidebar** (resizable, its width remembered) lists projects by name and
  their sessions newest first, each as working, needs input or idle. Needs input
  means the session's state says so, or a permission or question is pending.
  Closed sessions are behind one toggle; a removed project shows only while it
  has open sessions, or with closed ones shown.
- **A new session** starts in the mode the form shows: the engineer's default
  (0009) until they pick another, and the form sends it either way. Start is
  enabled only once the default and the agent's modes are known, so a mode that
  loosens permissions always shows its warning first. Whether a mode loosens
  comes with the model listing (`GetAgentOptions`), so Start waits for that too.
  Each loosening mode is marked, here and on the settings page. A model list
  from the fallback says so, and the page asks again after 30 seconds.
- **A project's name** defaults to its folder's name, shown as the placeholder
  of the name field and never written into it.
- **Notifications:** the page asks the desktop host for a notice each time a
  session comes to need input, and keeps the dock badge at the number of open
  sessions that need it; the first list after launch only sets the badge. The
  main process shows a notice only while its window is not visible and focused,
  and a click opens that session.
- **The Agent Manager keeps each agent's status for 30 seconds,** with one check
  at a time per agent, since a status check of Codex starts its app-server.
  Failures are not kept, and creating a session checks afresh. A model list from
  the fallback, used when the agent cannot list its models, is kept 30 seconds
  too, so that the next read tries the agent again.
- **Focus:** after navigation the new page's heading takes the keyboard; a
  pending button keeps it; a session just created shows as loading for up to
  five seconds until the list brings its row, rather than as missing.
- **Accessibility and look:** components from shadcn/ui on Base UI, each with
  stories that run as tests with axe. Two light-theme colours are darker, so
  that small text passes the contrast check. Base UI's inline styles are turned
  off, so the production policy keeps refusing inline styles.
- **On desktop,** a folder picker fills a project's path, through one narrow,
  sender-checked preload function.
- **Version comparison** lives in `packages/protocol`, shared by the Agent
  Manager, the desktop app and the page; nothing compares versions as strings.

## Options rejected

- **File-based routes.** They need TanStack's router plugin and a generated
  route tree in every Vite build that compiles `packages/ui`: the desktop app,
  Storybook and Vitest.
- **Browser history.** The app's scheme serves files only, so reloading a route
  would find nothing; an SPA fallback in the security-reviewed file server is
  not worth it.
- **Memory history.** A reload loses the page, and tests have no URL to check.
- **Prefetching on hover.** Each Codex status or model check starts an
  app-server; hovering the sidebar would start several.
- **Sending the standard mode when the default is not known yet.** It would
  override the engineer's own default whenever the page had not read it.
- **Sending no mode and letting the Agent Manager apply its default.** A default
  changed by another client meanwhile would start a session looser than the one
  the form showed, without its warning.
- **A mode list apart from the models,** so Start need not wait for model
  discovery. It needs a protocol change; waiting is enough for now.
- **Writing the folder's name into the name field.** Whatever the engineer typed
  next was appended to it.
- **The page deciding whether to notify,** from `document.hasFocus()`. It does
  not say whether the window is hidden, and tests cannot rely on it.
- **Notifying on every change of the count.** The same session would notify
  again and again.
- **Sorting sessions by last change.** Rows would jump each time a state
  changed.
- **Inline styles allowed in production,** or a nonce. Turning off Base UI's
  style element costs one CSS rule.
- **Turning off axe's contrast rule.** Darkening two colours fixes the cause.
- **TanStack Virtual for the sidebar now.** The lists are short with closed
  sessions hidden; it is added when measured.

## Rationale

The shell is what the engineer looks at all day besides the chat: it has to show
at a glance which session needs them, without starting agent processes
needlessly or losing their place. Settled over two review rounds that ran the
built app.
