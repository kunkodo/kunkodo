---
id: 01a27fd9-fe7d-79b8-b2f1-0613400976bc
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T17:15:22Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 4
  }
authority: externally-informed
source_trust:
  vendor source code (Effect 4.2.1 checkout, TanStack DB packages on npm),
  vendor docs (Electron), and a run on Electron 45.7.0
needs_review: true
supersedes: []
links:
  - docs/workstreams/repo-scaffolding/entries/0021-decision-rpc-layer.md
  - docs/workstreams/repo-scaffolding/entries/0022-decision-client-state-layer.md
  - docs/workstreams/repo-scaffolding/entries/0025-decision-toolchain.md
  - https://tanstack.com/db/latest/docs/guides/sqlite-persistence
  - https://www.electronjs.org/docs/latest/tutorial/message-ports
---

## Choice

The window's page is the desktop app's only client of the Agent Manager. It runs
`packages/client` over the WebSocket, as repo-scaffolding 0021 and 0022 set out,
with TanStack DB's collections and live queries in the page.

Electron's main process does only what needs Node or the operating system, each
offered to the page through one narrow function of the preload:

- it starts the Agent Manager when none answers, as a process of its own run by
  Electron's Node, so that quitting the app leaves the agents working; a menu
  item stops it;
- it serves the page at `kunkodo://app`, registered as a standard, secure
  scheme, so that the page sends `Origin: kunkodo://app` and never `file://`;
- it reads the token (0004) and hands it to the page;
- it runs TanStack DB's SQLite store, through
  `@tanstack/electron-db-sqlite-persistence`, which keeps SQLite in the main
  process by design;
- it shows notifications and sets the dock badge when the page asks.

Closing the window hides it, so the page keeps following the sessions and can
still notify. Quitting the app stops notifications until it is opened again.
None of the Agent Manager's traffic passes through the main process.

Joining the pieces of a streamed message is one pure module in
`packages/client`, so any client can use it.

The web client waits. The Agent Manager serves a placeholder page in place of
its bundle of `packages/ui`, and the `?coordinator=` parameter goes with that
bundle. This replaces only the part of repo-scaffolding 0025 in which
`apps/agent-manager` builds and serves its own bundle of `packages/ui`.
`packages/ui` still takes its host configuration at boot, so the web client can
come back with a browser bundle and a sign-in link (0004).

When an Agent Manager is remote, later, the page connects to it the same way,
and the main process keeps that machine's token.

## Options rejected

- **The main process as the only client,** with the page talking to it over IPC
  or a MessagePort. It would add a second RPC interface to design, version and
  test, a projection of the Agent Manager's own; reverse repo-scaffolding 0021's
  rejection of custom IPC; and work against TanStack DB, whose Electron package
  keeps the collections in the page. Keeping the token out of the page gains
  little, since code running in the page could drive the IPC as well. If
  profiling shows a need to move work out of the page, Effect 4 can already run
  RPC over a MessagePort (`BrowserWorker.layer` takes one), so this stays open.
- **Both the page and the main process as clients,** the main process watching
  all sessions to notify when no window is open. The agent's first proposal. The
  operator asked why both were needed; hiding the window on close gives the same
  notifications with one client.
- **The Agent Manager as a child of the app.** Quitting the app would stop every
  running turn. The operator accepted the agent's recommendation to keep it
  running.
- **Keeping the web page alongside.** With a token required, it needs a sign-in
  link of its own, and the operator does not expect to use it: they would "be
  fine punting off the web implementation into a later backlog item".

## Rationale

One client keeps one tested path to the Agent Manager, keeps repo-scaffolding
0021 and 0022 as written, and leaves a later web client almost free. The main
process takes on only the jobs a sandboxed page cannot do. Checked: with the
scheme registered as standard and secure, Electron 45.7.0 sends the scheme as
the WebSocket's `Origin`; without `standard` it sends `null`, which the Agent
Manager refuses.
