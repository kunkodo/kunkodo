# AGENTS.md: `@kunkodo/workstream-coordinator`

`@kunkodo/workstream-coordinator` (`apps/workstream-coordinator`): the shared
service holding workstreams. Licensed **FSL-1.1-ALv2** (see `LICENSE`).

`src/main.ts` runs `CoordinatorLive` with `NodeRuntime.runMain`. It serves
`ClientCoordinatorRpcs` at `/rpc/client` and `ManagerCoordinatorRpcs` at
`/rpc/manager`, both over WebSocket. `Health` reports the package version on
both groups. An authenticated client can ask the process to stop with
`Shutdown`.

- **Store** (`src/WorkstreamStore.ts`): workstreams, entries and sessions in
  them (workstream-coordinator-core 0010–0014). Every write runs in a
  transaction of its own (`ownTransaction` in `src/ChangeLog.ts`), appends its
  changes to the one gapless change log, records its idempotency key with its
  answer, and wakes `ChangeFeed` once committed. Never call a write inside a
  transaction. Entries and changes are never updated or deleted: the migration's
  triggers refuse it.
- **The engineer and the agents.** The client group writes as the engineer,
  named by `KUNKODO_ENGINEER_NAME` or the OS user name. The manager group acts
  for a session, and the agent's limits (0003, 0013) are checked in the store,
  not only in the Agent Manager. A detach also keeps when the session was last
  detached (`session_detachments`), which `FindSessionWorkstream` on the manager
  group answers as `detachedAt` for a session in none, so that its agent can be
  told why (0028).
- **Checkers** (decision-review 0009, 0025). The Agent Manager declares the
  `checker` role on `AttachStartedSession`. The store keeps it in
  `checker_sessions` across moves and detaches. `WriteSessionCheck` requires
  that role and an attachment to the workstream. Results name decisions from the
  checked session in that workstream through the checked turn.
  `CheckerWriteForbidden` refuses ordinary agent writes from that role.
- **Decision writes and reviews.** A new externally informed decision requires
  source trust (decision-review 0026). A review's optional `seenThrough` cursor
  lets the store refuse with `ReviewConflict` if a person's review of one of its
  targets committed after that cursor (0016).
- **Version:** `version` in `package.json` is what `Health` reports. Raise the
  minor whenever a protocol changes (client 0014). 0.4.0 adds `detachedAt`.
  0.5.0 adds checker sessions and the `check` entry, requires source trust on
  externally informed decisions, and adds a review's `seenThrough`
  (decision-review).

- **Access:** `@kunkodo/local-server` listens on `127.0.0.1` with proofs
  specific to the Coordinator. Only the placeholder and challenge are public
  routes. The desktop origin `kunkodo://app` is allowed, along with origins set
  in `KUNKODO_COORDINATOR_ALLOWED_ORIGINS` (comma-separated).
- **Data:** its SQLite file is in the `workstream-coordinator` folder of the
  Kunkodo data root: the OS app-data location, or `KUNKODO_DATA_DIR` (decision
  0031, `@kunkodo/data-directory`). The directory is private. The Coordinator
  acquires an exclusive SQLite lock before taking its own `client-token`.
- **Two dialects:** its store is SQLite now and Postgres for teams (decision
  0020), so migrations (`src/migrations.ts`) and queries must stay
  dialect-portable: TEXT ids and JSON, BIGINT millisecond timestamps, no STRICT
  tables, explicit `CAST`s for parameters in an `INSERT … SELECT`, and the
  generic `Migrator.make`. Branch with `sql.onDialectOrElse` only where it
  cannot be avoided, as the triggers do.
- **Tests:** the migrations, the store and the feed on SQLite and on PGlite
  (`@effect/sql-pglite`, see `src/test/Dialects.ts` and `storesOn` in
  `src/test/TestStores.ts`), and the RPC handlers with `RpcTest`.
  `pnpm test:e2e` starts the built server and checks its access rules, its
  startup lock, and a round trip of workstreams, entries and the change feed
  across a restart.
