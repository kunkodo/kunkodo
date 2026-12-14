# AGENTS.md: `@kunkodo/workstream-coordinator`

`@kunkodo/workstream-coordinator` (`apps/workstream-coordinator`): the shared
service holding workstreams. Licensed **FSL-1.1-ALv2**, not Apache-2.0 (see
`LICENSE`).

`src/main.ts` runs `CoordinatorLive` with `NodeRuntime.runMain`. It serves
`ClientCoordinatorRpcs` at `/rpc/client` and `ManagerCoordinatorRpcs` at
`/rpc/manager`, both over WebSocket.

- **Data:** its SQLite file is in the `workstream-coordinator` folder of the
  Kunkodo data root: the OS app-data location, or `KUNKODO_DATA_DIR` (decision
  0031, `@kunkodo/protocol/DataDirectory`).
- **Two dialects:** its store is SQLite now and Postgres for teams (decision
  0020), so migrations (`src/migrations.ts`, empty so far) must stay
  dialect-portable: TEXT ids and JSON, and the generic `Migrator.make`.
- **Tests:** the migrator on SQLite and on PGlite (`@effect/sql-pglite`), and
  the RPC handlers with `RpcTest`.
