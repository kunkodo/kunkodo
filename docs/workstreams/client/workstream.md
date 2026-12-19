---
id: 01a27fd9-fe7b-797e-9930-bc2155b1fece
title: The client
stage: active
epic: 2 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../agent-manager-core/workstream.md
  - ../repo-scaffolding/workstream.md
sessions:
  - id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef
---

Epic 2: build the first real client, the desktop app, on the Agent Manager that
epic 1 built. It has to give the engineer sessions they can start, talk to,
approve and stop, on Claude Code and Codex alike, and that survive the Agent
Manager restarting. With epic 3 (the Workstream Coordinator core) after it,
Kunkodo is then built inside itself.

Settled at the start, and approved in 0006:

- **Scope.** The desktop app first, as the smallest client the engineer would
  use every day, plus what epic 1 left that it needs: 0001.
- **Architecture.** The window's page is the only client of the Agent Manager.
  Electron's main process starts the Agent Manager, serves the page at
  `kunkodo://app`, holds the token and the cache, and shows notifications. The
  web client waits: 0002.
- **UI stack.** Tailwind v4, shadcn/ui on Base UI, TanStack Router, Streamdown
  on Shiki, @pierre/diffs, and Storybook 11 with Chromatic for reviewing the
  UI: 0003.
- **Access.** Every client presents a token, local clients included: 0004.
- **Process.** As in epic 1: decisions recorded as the work goes, reviewed at
  the end. Storybook goes first, in its own pull request: 0005.

Recorded as the epic goes, for the operator's review at the end (0005):

- **Storybook setup.** The shadcn preset, the CLI kept out of the dependencies,
  stories as browser tests, and Chromatic in both themes: 0007.
- **Cursors on actions and renaming.** Actions return the cursor of the update
  they cause; a new call for answering permissions keeps older clients working;
  the desktop app checks the Agent Manager's version: 0008.
- **Modes, models and the default mode.** Asked of each agent, with `loosens` to
  warn; Claude's `plan` counts as loosening; a default mode of the engineer's
  choice: 0009.
- **The session list feed.** A revision per session and a durable cursor across
  restarts: 0010.
- **Questions from the agent.** Their own updates and calls, answered by option
  index; Codex's secret questions and its own prompts declined; the gaps between
  the agents: 0011.
- **Proof of possession.** The token never goes on the wire: client and Agent
  Manager prove it to each other before any RPC; `127.0.0.1` only; the
  placeholder page; two accepted risks: 0012.
- **The client layer.** TanStack DB rc.1.8, feeds that resume from their cursor,
  the transcript fold, the cache seam for step 6, and optimistic actions that
  never report an accepted action as failed: 0013.
- **The desktop shell.** `kunkodo://app`, finding, starting and replacing the
  Agent Manager (a `Shutdown` RPC; version 0.1.0), the cache over `node:sqlite`,
  and a desktop end-to-end test in CI: 0014.
- **The app shell.** Routes on hash history, the sidebar and its activity rule,
  the new-session and settings pages, notifications, and agent status kept 30 s
  in the Agent Manager: 0015.
- **The chat.** The header, the virtualized transcript, plain text while a code
  block streams, diffs on one highlighter, the cards, the waiting list, and
  links through the system's browser: 0016.
- **Packaging.** electron-builder, never signed, the fuses, remote debugging
  refused, the login shell's PATH, and the packaged app tested in CI on Linux
  and macOS: 0017.
- **What runs the Agent Manager.** Electron's own binary as Node for now, with
  the `runAsNode` fuse on; `utilityProcess` cannot outlive the app; revisited
  before signing: 0018.
- **The UX sweep.** Unavailable agents shown but not chosen; status kept only
  when ready; "missing" only on `SessionNotFound`; a session's model fixed at
  first start; pending prompts, saves and answers kept in memory by their key;
  forgetting only what is known; late replies yield to the engineer; Start and
  Retry in the connection notice: 0019.
- **Story tests.** A story is a picture; a check that shows the same picture is
  a `Story.test` on it, experimental in Storybook 11.0.6, with its snapshot
  turned off; component checks stay in Storybook: 0020.

The operator approved 0007 to 0020 at the end of the epic: 0021.

## Steps

1. **Storybook** (its own pull request): Tailwind v4, shadcn/ui on Base UI,
   Storybook 11 with the docs, accessibility and Vitest addons, and the
   Chromatic workflow. These workstream records go with it.
2. **Protocol and Agent Manager:** actions return the cursor of the update they
   cause; renaming a session; listing each agent's modes and models; a default
   mode of the engineer's choice; a feed across all sessions.
3. **Questions from the agent,** for Claude and Codex both.
4. **Access:** the token (0004); the Agent Manager's placeholder page in place
   of the `packages/ui` bundle; `?coordinator=` removed.
5. **Client layer** (`packages/client`): feeds that resume from their cursor,
   joining streamed pieces, the TanStack DB adapter and optimistic answers.
6. **Desktop shell:** `kunkodo://app`, starting or finding the Agent Manager,
   the token, TanStack DB's SQLite store, hiding on close, notifications, the
   dock badge and stopping the Agent Manager.
7. **App shell and sessions:** routes, the sidebar, projects, agent status and
   creating a session.
8. **The chat:** the transcript, tool calls and diffs, plans, the message box,
   permission, plan and question cards, modes and models, and the session's own
   actions.
9. **Packaging:** an unsigned macOS build, and a Linux build in CI.
10. **Finish:** live runs, a review of the whole branch, CI's steps in a Linux
    container on Node 24 and 26, then the pull request.

## Left to later epics

- **The web client:** the Agent Manager serving `packages/ui` again, and its
  sign-in link (0002, 0004).
- **Remote access** to an Agent Manager on another machine, with pairing (0004).
- **Signing, notarization and automatic updates** of the desktop app; Windows
  and Linux builds that are released, not only built (0001).
- **What runs the Agent Manager, before signing** (0018). With a signed app, the
  `runAsNode` fuse lets anyone run code under Kunkodo's identity. Revisit the
  requirement that the Agent Manager outlives the app (0014), and the approach:
  for example installing it as a launchd service through `SMAppService`, on the
  system's Node or on one the app ships, so the fuse can go off.
- **Visual design** beyond a dense, quiet default (0001).
- From epic 1, still waiting: subagents; goals, background work and scheduled
  work; `opusplan`; starting a worktree from the remote; cleaning up worktrees
  by policy (0001).
- **Joining streamed pieces on the server,** if replaying a long session proves
  slow; the client joins them for now (0001).
- Terminals, a separate diff-review pane, browser preview, a file tree,
  attachments and the phone app (0001).
- **Authenticating the WebSocket itself,** closing the gap between the challenge
  and the socket (0012).
- **macOS access control lists** on a custom data directory (0012).
- **Ending a probe's helpers** (from epic 1): `endProcesses` can leave running a
  helper of a status or model check that hides its environment and outlives the
  CLI, since such a check ends before its processes count as proven by age. Seen
  with a stand-in CLI, not with Codex 0.177.4.
- **A first prompt when creating a session.** `CreateSession` takes an optional
  first prompt, with its idempotency key, that the Agent Manager queues when it
  writes the session, and the New Session form asks for it. Today a session is
  created and then prompted in two steps (agent-manager-core 0013), and the form
  sends you to the session page for the first prompt. One call keeps it all or
  nothing for every client; a protocol change under 0014's version rule.
- **Autocomplete for a new project's folder.** The field takes a typed path, and
  on desktop the folder picker fills it (0015); typing suggests nothing.
  Suggestions would list folders on the Agent Manager's machine, which is not
  the client's once the Agent Manager can be remote.
- **Refreshing projects when a session names an unknown one,** so sessions of a
  project registered by another client show under it at once (0013).
- **Carrying the message id on the update that dispatches a prompt,** and the
  ids of dropped prompts, so the waiting list need not be inferred (0016).
- **Keeping drafts and pending prompts across app restarts.** Since 0019 they
  survive leaving the page, in memory; they are lost when the app quits (0016).
- **UX polish left from the sweep** (0019): tool cards and thoughts close when
  scrolled out of view; "Stop Agent Manager" asks no confirmation while sessions
  run; the "Show closed sessions" toggle forgets its state; truncated text has
  no tooltip; very wide windows waste space; terms differ ("Remove worktree"
  beside "Remove checkout", title beside name); "No such session" and "No such
  project" pages are dead ends; the plan card shows raw JSON arguments; question
  cards do not say which question needs an answer, Other erases a typed answer,
  and the answer field is one line; small copy gaps.
- **A notice for a session list that stops updating.** While the connection is
  live, a failed session list shows only as a red "Session list not updating" in
  the sidebar (0019); the main area says nothing and offers no action.
- **Component unit tests into stories** (0020). `ConnectionState.test.tsx` and
  `Markdown.test.tsx` check components by rendering them to a string. Fold the
  checks their stories lack into those stories as tests, and delete the files.
- **How permission modes are presented.** The warning on a mode that loosens
  permissions (`LoosensWarning` in `components/agents/Warnings.tsx`, and the
  "(loosens permissions)" mark in mode lists; 0009, 0015) reads as alarming for
  modes that are more and more the default, such as Claude's auto, accept-edits
  and bypass modes. To review for Claude and Codex alike: its wording, its
  severity styling, and when it shows.
- **Offering the `node:sqlite` driver to TanStack DB,** once Electron's Node is
  26, where `node:sqlite` is stable (0014). TanStack's Node persistence uses the
  native `better-sqlite3`, and its Electron package ships no driver, so
  `apps/desktop/src/main/NodeSqliteDriver.ts` fills a gap no package covers. If
  TanStack took it, the app could depend on theirs. Posting to their repository
  waits for the operator.
- **A size limit for the Agent Manager's log** (0014).
- **Timers in the hidden window** (0014). Closing the window hides it, and no
  `backgroundThrottling` setting is made, so Chromium probably throttles the
  hidden page's timers. Messages over the WebSocket are not affected, but
  timer-driven work may slow while hidden, such as the reconnect backoff after
  the Agent Manager restarts. To measure, then decide whether to turn throttling
  off for the window.
- **A tray icon on Linux and Windows,** where a hidden window leaves the app
  with nothing to click (0014).
- **Clipboard writes from the page,** which the permission handler refuses
  (0014).
- **A project feed,** so that projects changed by another client show at once
  (0013).
- **Codex asking in text.** Codex offers its question tool only through tool
  search, and may use its asynchronous tool, which asks in text, instead. To
  look at: telling Codex to prefer `request_user_input` (0011).
- **MCP approvals for Codex** when the engineer turned
  `features.tool_call_mcp_elicitation` off: they are declined (0011).
- **Open outcome unions** for permissions and questions (0011).
- **Projects in the session list feed,** and clearing a session's title (0008,
  0010).
- **TypeScript 7.1,** once `@effect/tsgo` publishes a release that supports it
  (0.78.0 stops at 7.1's release candidate). 7.1 has the compiler API that
  Storybook's own docgen needs, so `react-docgen` (deprecated, and removed in
  Storybook 12) can go, along with the hand-written variant and size lists in
  `button.stories.tsx` that it can't infer from class-variance-authority (0007).
- **Accessibility checks in the dark theme.** Story tests run in the light theme
  only; Chromatic shows both.
- **Surfacing axe's "needs review" results** (0020). The story tests fail only
  on violations, and Chromatic's API reports only violations, so axe's
  incomplete results show only in the a11y panel's Inconclusive tab. An axe
  sweep of every story in both themes found three real problems that way. Either
  a small preview addon, listed before the a11y addon, that warns on incomplete
  results a story hasn't marked as reviewed (it relies on hook ordering
  Storybook doesn't document), or the sweep kept as a script, by hand or in CI,
  which also covers the dark theme.
- **One set of modes across the agents** (0009). Each driver reports its agent's
  own modes (`GetAgentOptions`), so the engineer learns two lists that overlap
  but don't match: Claude's Ask, Accept edits, Plan, Don't ask, Auto and Full
  access, and Codex's Read only, Workspace, Workspace never ask, Auto and Full
  access, each with its own descriptions and loosening. Consider a consistent
  abstraction instead: a small set of Kunkodo modes, each mapped by its driver
  to the agent's own settings, with the agent's native mode kept visible or
  reachable where the mapping is lossy. To weigh: which modes have no
  counterpart (Claude's Plan and Accept edits, Codex's Read only), how a session
  shows a mode its agent set by itself, what the default mode setting becomes,
  and parity. Goes with the review of how permission modes are presented.
- **A mode list apart from the model listing,** so the new-session form need not
  wait for model discovery before Start (0015).
- **The login shell's other variables** for the packaged app: it takes only
  PATH, so API keys, Bedrock settings or `CODEX_HOME` set in a shell profile do
  not reach the agents when the app is opened from Finder (0017).
- **Codex requests Kunkodo cannot ask about yet:** a request for more
  permissions, a command that asks for more than it shows, and Codex's dynamic
  tool calls are declined, with a notice for the first two. Claude has no
  counterpart to these today; when Codex's are answerable, they get cards like
  Claude's.
- **A highlighted diff for Claude's edit approvals.** Codex sends a diff with
  its file-change approvals, which shows highlighted, with changed lines marked;
  Claude's Edit and Write requests carry only their arguments, so the card shows
  `old_string` and `new_string`, or a Write's contents, as plain text. Build a
  diff from those strings and show it through the same `Patch` view, with the
  language from the file's extension (0016).
- **Plan approval for Codex.** Claude's plan mode ends in a plan the engineer
  approves; Codex's ends with a plan and no request, so its plan shows without
  approve and reject (0016).
- **Claude in CI's end-to-end tests.** CI drives a stand-in Codex app-server; a
  stand-in for Claude's SDK would let the same flows run for both.
- **Small fixes found by the final review:** a notice can miss changes merged
  into one update; `ListPendingQuestionRequests` has no caller in the client
  yet; Claude's `plan` mode description lacks Codex's caveat; a model
  description cut at its length limit can split a surrogate pair; a stale
  default mode warns on every read; a refused mode gets the driver's notice and
  a second, generic one, for both agents; Codex's notice names the raw mode id;
  a session list retry resuming from a failed commit's checkpoint is not caught
  by a test. The agent-manager-core and repo-scaffolding backlogs still list
  work this epic did.
- The Workstream Coordinator listens on every interface and checks no `Origin`.
  It answers only Health today; epic 3 gives it the Agent Manager's guard.
