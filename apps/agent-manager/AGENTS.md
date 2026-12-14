# AGENTS.md: `@kunkodo/agent-manager`

`@kunkodo/agent-manager` (`apps/agent-manager`): the per-machine service: RPC
over WebSocket, its SQLite store, and the browser UI.

`src/main.ts` runs `AgentManagerLive` with `NodeRuntime.runMain`. It serves
`ClientManagerRpcs` over WebSocket at `/rpc` and its own browser bundle of
`packages/ui` (`src/browser/`). Settings come from `Config`
(`AgentManagerConfig`).

- **Data:** its SQLite file is in the `agent-manager` folder of the Kunkodo data
  root: the OS app-data location, or `KUNKODO_DATA_DIR` (decision 0031,
  `@kunkodo/protocol/DataDirectory`). `SqliteMigrator` migrates it on startup
  from `src/migrations.ts`, which is empty so far.
- **Build:** one `vite.config.ts` with two environments, built together by
  `vite build`: `client` (the browser bundle, to `dist/public`) and `server` (to
  `dist/server/main.js`, every dependency bundled). The server serves the UI
  from `../public` relative to its own file, so the two must stay side by side.
- **Tests:** the RPC handlers with `RpcTest`, and the database (migrator and
  bookkeeping table) on a temporary data directory.
