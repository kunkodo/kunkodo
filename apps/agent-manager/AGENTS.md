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
    restart caught mid-turn. Rows are never deleted.
  - `UpdateLog`: each session's transcript. `append` gives an update the
    session's next cursor (from 1, no gaps) and returns once it is committed, so
    publish what it returns. Appending a `state_update` is the only way to set a
    session's `state`. `appendUserMessage` takes a prompt's idempotency key.
  - `PermissionStore`: pending and answered permission requests. A request is
    answered once.

  Rules they share:
  - Rows are decoded and encoded with the protocol's schemas through
    `SqlSchema`.
  - They fail with the protocol's errors: the specific one where the store can
    tell (`SessionNotFound`, `ProjectHasOpenSessions`,
    `PermissionAlreadyAnswered`), and `StoreError` for a database or schema
    failure. `StoreError` carries the operation and the kind of failure; the
    cause is logged here and not sent (`src/StoreFailure.ts`).
  - A method that reads and then writes does both in one transaction.
  - Callers pass ids in. `IdGenerator` mints them (UUIDv7, from Effect's
    `SecureRandom` and `Clock`). The stores take timestamps from `Clock`.

- **Build:** one `vite.config.ts` with two environments, built together by
  `vite build`: `client` (the browser bundle, to `dist/public`) and `server` (to
  `dist/server/main.js`, every dependency bundled). The server serves the UI
  from `../public` relative to its own file, so the two must stay side by side.
- **Tests:** the RPC handlers with `RpcTest`; the database, its migrations and
  the stores with the real SQLite driver on a temporary data directory
  (`src/TestStores.ts`). A store call is too short for two fibers to overlap by
  accident, so tests of what happens when calls arrive together run them with
  `interleaved`.
