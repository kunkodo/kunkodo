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
    in the same transaction. Closing drops the prompts still waiting.
  - `UpdateLog`: each session's transcript. `append` gives an update the
    session's next cursor (from 1, no gaps). Appending a `state_update` is the
    only way to set a session's `state`. It also holds the prompt queue:
    `appendUserMessage` accepts a prompt, with its idempotency key, and
    `dispatchNext` takes the oldest one waiting and sets the session `running`.
    Dispatch before handing the prompt to the driver: delivery is at most once,
    and a crash in between is found as an interrupted turn.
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
    add a store method that makes both.
  - Callers pass ids in. `IdGenerator` mints them (UUIDv7, from Effect's
    `SecureRandom` and `Clock`). The stores take timestamps from `Clock`.

- **Drivers** implement `src/AgentDriver.ts`. The session manager owns prompt
  ordering, persistence, permission ids and session state. Give each open
  process its own scope and consume its events once. Match a withdrawn
  permission by tool call id. Keep native session ids inside the manager.
  - `ClaudeDriver.layer` runs installed Claude Code 2.1.326 or newer. Set
    `KUNKODO_CLAUDE_PATH` to an absolute executable path to override PATH and
    the desktop install locations. The SDK loads user, project and local
    settings with the Claude Code prompt. Permission modes are `default`,
    `acceptEdits`, `plan` and `dontAsk`. A session grant lasts for the live CLI
    process. The driver hides interactive questions and plan exit until the
    client can handle them.
  - Use `FakeDriver.layer` for session manager tests. Await `nextSession` and
    its `nextTurn`, then emit events or fail the process with `exit`. Set
    `failOpen` or `failStartTurn` for a single failure. Driver tests use
    `ClaudeDriver.layerWith` and a fake SDK.
  - Run `pnpm --filter @kunkodo/agent-manager live:claude` manually. It uses the
    installed CLI and login in a temporary folder, spends model capacity and
    runs the engineer's configured hooks and MCP servers. Keep it out of CI and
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

- **Build:** one `vite.config.ts` with two environments, built together by
  `vite build`: `client` (the browser bundle, to `dist/public`) and `server` (to
  `dist/server/main.js`, with a `ClaudeDriver.js` entry for the live check and
  shared chunks under `assets/`). Ship the whole server folder. It serves the UI
  from `../public` relative to its own file, so the two must stay side by side.
- **Tests:** the RPC handlers with `RpcTest`; the database, its migrations and
  the stores with the real SQLite driver on a temporary data directory
  (`src/TestStores.ts`). A store call is too short for two fibers to overlap by
  accident, so tests of what happens when calls arrive together run them with
  `interleaved`, or with `meanwhile` to put one between two given statements of
  the other. `refuse` makes one kind of statement fail, to test that what came
  before it rolls back. The git services run the real `git` on temporary
  repositories, without the user's git config (`src/TestGit.ts`).
