# AGENTS.md: `@kunkodo/protocol`

`@kunkodo/protocol` (`packages/protocol`): the contracts between Kunkodo's
processes: Effect Schemas and the RPC groups for every boundary.

It owns the `effect/rpc` group definitions (decision 0021), each named after
both sides of its connection: `ClientManagerRpcs` (client ↔ Agent Manager),
`ClientCoordinatorRpcs` (client ↔ Coordinator) and `ManagerCoordinatorRpcs`
(Agent Manager ↔ Coordinator). Each group is in a file of the same name.

- **Boundary:** definitions only: no handlers, no transports. The main entry
  (`src/index.ts`) runs in browsers, so nothing in it may import Node.
- **Agent Manager:** `ClientManagerRpcs` defines the full client contract. The
  server and Health test servers use `ClientManagerHealthRpcs` until the project
  and session handlers are wired. The update stream carries per-session cursors.
  Skip `sessionUpdate: "unknown"` while advancing the cursor.
- **Tests:** each schema round-trips through JSON.
