# AGENTS.md: `@kunkodo/workstream-coordinator`

`@kunkodo/workstream-coordinator` (`apps/workstream-coordinator`): the shared
service holding workstreams. Licensed **FSL-1.1-ALv2** (see `LICENSE`).

`src/main.ts` runs `CoordinatorLive` with `NodeRuntime.runMain`. It serves
`ClientCoordinatorRpcs` at `/rpc/client` and `ManagerCoordinatorRpcs` at
`/rpc/manager`, both over WebSocket. `Health` reports the package version on
both groups. An authenticated client can ask the process to stop with
`Shutdown`.

- **Access:** `@kunkodo/local-server` listens on `127.0.0.1` with proofs
  specific to the Coordinator. Only the placeholder and challenge are public
  routes. The desktop origin `kunkodo://app` is allowed, along with origins set
  in `KUNKODO_COORDINATOR_ALLOWED_ORIGINS` (comma-separated).
- **Data:** its SQLite file is in the `workstream-coordinator` folder of the
  Kunkodo data root: the OS app-data location, or `KUNKODO_DATA_DIR` (decision
  0031, `@kunkodo/data-directory`). The directory is private. The Coordinator
  acquires an exclusive SQLite lock before taking its own `client-token`.
- **Two dialects:** its store is SQLite now and Postgres for teams (decision
  0020), so migrations (`src/migrations.ts`, empty so far) must stay
  dialect-portable: TEXT ids and JSON, and the generic `Migrator.make`.
- **Tests:** the migrator on SQLite and on PGlite (`@effect/sql-pglite`), and
  the RPC handlers with `RpcTest`. `pnpm test:e2e` starts the built server and
  checks its access rules and startup lock.
