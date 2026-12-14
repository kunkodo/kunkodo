# AGENTS.md: `@kunkodo/protocol`

`@kunkodo/protocol` (`packages/protocol`): the contracts between Kunkodo's
processes: Effect Schemas and the RPC groups for every boundary, and the data
directory layout.

It owns the `effect/rpc` group definitions (decision 0021), each named after
both sides of its connection: `ClientManagerRpcs` (client ↔ Agent Manager),
`ClientCoordinatorRpcs` (client ↔ Coordinator) and `ManagerCoordinatorRpcs`
(Agent Manager ↔ Coordinator). Each group is in a file of the same name.

- **Boundary:** definitions only: no handlers, no transports. The main entry
  (`src/index.ts`) runs in browsers, so it must not import Node.
- **`DataDirectory`:** the services' data directory (decision 0031), a separate
  Node-only entry, `@kunkodo/protocol/DataDirectory`. Keep it out of
  `src/index.ts`.
- **Tests:** each schema round-trips through JSON.
