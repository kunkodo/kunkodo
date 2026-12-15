# AGENTS.md: `@kunkodo/agent-manager`

`@kunkodo/agent-manager` (`apps/agent-manager`): the per-machine service: RPC
over WebSocket, its SQLite store, and the browser UI.

`src/main.ts` runs `AgentManagerLive` with `NodeRuntime.runMain`. It serves
`ClientManagerRpcs` over WebSocket at `/rpc` and its own browser bundle of
`packages/ui` (`src/browser/`). Settings come from `Config`
(`AgentManagerConfig`).

- **Data:** its SQLite file is in the `agent-manager` folder of the Kunkodo data
  root: the OS app-data location, or `KUNKODO_DATA_DIR` (decision 0031,
  `@kunkodo/data-directory`). `SqliteMigrator` migrates it on startup from
  `src/migrations.ts`. Migrations only go forward: add the next id, never edit
  one that has shipped. Ids are TEXT UUIDv7, timestamps are INTEGER Unix
  milliseconds, and JSON goes in TEXT columns decoded with Schema.
- **Stores:** four services over that database, merged as `StoresLive`
  (`src/Stores.ts`). Nothing else queries it.
  - `ProjectStore`: registered projects (decision 0010). Removing a project
    marks its row removed and keeps it, so its closed sessions still have a
    project. It is refused while the project has an open session.
  - `SessionStore`: sessions, and beside them what never leaves the Agent
    Manager: the driver's own session id, and the mark on a session that a
    restart caught mid-turn. Rows are never deleted. Changing the config, the
    title or the checkout, or closing, also logs the update that announces it,
    in the same transaction. What recovery and closing need (`isClosed`,
    `listUnfinished`, `listWithUndispatched`, `recover`, `close`) works by id,
    so a session whose row cannot be read can still be settled and closed.
    `recover` settles a turn that was cut off, in one transaction.
  - `UpdateLog`: each session's transcript. `append` gives an update the
    session's next cursor (from 1, no gaps). Appending a `state_update` is the
    only way to set a session's `state`. It also holds the prompt queue:
    `appendUserMessage` accepts a prompt, with its idempotency key, and
    `dispatchNext` takes the oldest one waiting and sets the session `running`.
    Dispatch before handing the prompt to the driver: delivery is at most once,
    and a crash in between is found as an interrupted turn. A waiting prompt
    that cannot be read is dropped with a notice, and the next one is taken.
  - `PermissionStore`: pending and answered permission requests. A request is
    answered once. Recording and answering each log their update.

  Rules they share:
  - Rows are decoded and encoded with the protocol's schemas through
    `SqlSchema`. What a write returns is the stored row, decoded, never the
    caller's input.
  - They fail with the protocol's errors: the specific one where the store can
    tell (`SessionNotFound`, `ProjectHasOpenSessions`,
    `PermissionAlreadyAnswered`), and `StoreError` for a database or schema
    failure. `StoreError` carries the operation and the kind of failure; the
    cause is logged here and not sent (`src/StoreFailure.ts`). A transcript
    entry that cannot be decoded is replayed as an error `notice` instead, and
    the lists of projects, sessions and pending permissions leave such a row
    out, so that one bad row does not block the rest. Only its id is logged.
  - A method that reads and then writes, or writes twice, does it in one
    transaction of its own (`ownTransaction` in `src/SessionLog.ts`). It returns
    once that is committed, so publish what it returns. Calling it inside
    another transaction is a defect. Where two writes have to be made together,
    add a store method that makes both. Make the call, the publishing and the
    use of the result uninterruptible as a whole: an interruption can land
    between the commit and the return.
  - Callers pass ids in. `IdGenerator` mints them (UUIDv7, from Effect's
    `SecureRandom` and `Clock`). The stores take timestamps from `Clock`.

- **Drivers** implement `src/AgentDriver.ts`. The session manager owns prompt
  ordering, persistence, permission ids and session state. Give each open
  process its own scope and consume its events once. Match a withdrawn
  permission by tool call id. Keep native session ids inside the manager.
  - When `events` fails, the process is gone or given up: close its scope, which
    also ends what it left behind.
  - `ClaudeDriver.layer` runs the installed Claude Code, 2.1.326 or newer. Set
    `KUNKODO_CLAUDE_PATH` to an absolute path to override the search of PATH and
    the usual install locations. User, project and local settings, hooks, skills
    and MCP servers load as in the CLI. Permission modes are `default`,
    `acceptEdits`, `plan` and `dontAsk`. "Allow always" lasts as long as the CLI
    process.
  - `open` fails with `AgentSessionLost` only when the CLI has no conversation
    for the id and its transcripts can be read. Anything that may pass is an
    `AgentError`, which keeps the id.
  - It turns off what epic 1 cannot show: questions to the user, background
    commands and scheduled work. A plan is reported as a `plan_update` and never
    approved. The user leaves plan mode through `setConfig`.
  - Every driver starts its CLI with `startAgentProcess` (`AgentProcess.ts`),
    passes it `agentEnvironment()`, and runs `end` from its scope's finalizer.
    Nothing else may signal a process. `NativeIds` keeps the CLI's session ids
    out of updates, streamed text included.
  - Use `FakeDriver.layer` for session manager tests. Await `nextSession` and
    its `nextTurn`, then emit events or fail the process with `exit`. Set
    `failOpen` or `failStartTurn` for a single failure. Driver tests use
    `ClaudeDriver.layerWith` and a fake SDK.
  - Run `pnpm --filter @kunkodo/agent-manager live:claude` after changing the
    Claude driver. It bundles the driver with `vite.live.config.ts`, then uses
    the installed CLI and login in a temporary folder. It spends model capacity
    and runs the engineer's hooks, so it takes minutes. Keep it out of CI and
    `pnpm test`.
- **Git:** three services over the installed `git`, with errors of their own
  that the RPC handlers map to the protocol's.
  - `Git`: runs one command. Nothing else starts `git`. Read only plumbing or
    `--porcelain` output.
  - `Repositories`: finds the checkout a path belongs to. Store the path it
    returns, not the one the client sent.
  - `Worktrees`: a session's checkout, its own worktree or the shared one. Run
    the `discard` that `create` returns if the session does not come to exist.
    `remove` never loses work without failing first, except files the repository
    ignores. Never run `git worktree prune`: it also drops the user's own
    worktrees whose folders are away.
- **Sessions:** `SessionManager` has the session and permission operations of
  `ClientManagerRpcs`, with their success and error types. It is not wired to
  the RPC handlers yet.
  - `src/SessionActors.ts` runs the sessions. Each has an in-memory actor with a
    lock, and, once it has a prompt to run, one runner fiber, which alone opens
    the agent process, starts turns and ends the process. Write to a session
    only inside `locked`: it is uninterruptible and wakes the feed. Never call a
    driver inside it.
  - `UpdateFeed`: the live stream. Subscribers read the log themselves and are
    only woken, so nothing is queued for them.
  - A driver is found by agent kind in `AgentDrivers`. Git work goes through
    `SessionCheckouts`, whose real layer is still to be written.
  - An agent that cannot start leaves its prompts waiting, with a notice. The
    next prompt, config change or restart tries again; no timer does.
  - Stopping the Agent Manager ends every process and writes nothing. A running
    turn is found `running` by the next start, as after a crash.
  - `KUNKODO_AGENT_IDLE_TIMEOUT` (`SessionSettings`, default 10 minutes): when
    an idle agent process is ended. Its session stays open.

- **Build:** one `vite.config.ts` with two environments, built together by
  `vite build`: `client` (the browser bundle, to `dist/public`) and `server` (to
  `dist/server/main.js`, every dependency bundled). The server serves the UI
  from `../public` relative to its own file, so the two must stay side by side.
- **Tests:** the RPC handlers with `RpcTest`; the database, its migrations and
  the stores with the real SQLite driver on a temporary data directory
  (`src/TestStores.ts`). A store call is too short for two fibers to overlap by
  accident, so tests of what happens when calls arrive together run them with
  `interleaved`, or with `meanwhile` to put one between two given statements of
  the other. `refuse` makes one kind of statement fail, to test that what came
  before it rolls back. The git services run the real `git` on temporary
  repositories, without the user's git config (`src/TestGit.ts`). The session
  manager runs on those stores with `FakeDriver` and `FakeCheckouts`
  (`src/TestManager.ts`), and its races are swept over every step of the
  operation they race with.
