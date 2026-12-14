# AGENTS.md: `@kunkodo/protocol`

`@kunkodo/protocol` (`packages/protocol`): the contracts between Kunkodo's
processes: Effect Schemas and the RPC groups for every boundary, and the data
directory layout.

It owns the `effect/rpc` group definitions (decision 0021), each named after
both sides of its connection: `ClientManagerRpcs` (client ↔ Agent Manager),
`ClientCoordinatorRpcs` (client ↔ Coordinator) and `ManagerCoordinatorRpcs`
(Agent Manager ↔ Coordinator). Each group is in a file of the same name.

- **Boundary:** definitions only: no handlers, no transports. The main entry
  (`src/index.ts`) runs in browsers, so nothing in it may import Node.
- **Tests:** each schema round-trips through JSON.
