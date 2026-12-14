# AGENTS.md: `@kunkodo/workflow`

`@kunkodo/workflow` (`packages/workflow`): the durable workflow engine wiring
and the data-workflow interpreter.

It owns `effect/workflow` and `effect/cluster` (decision 0023).
`WorkflowEngine.layer` builds `ClusterWorkflowEngine` on `SingleRunner` over
whichever `SqlClient` the app provides. `DataWorkflow` is the skeleton of the
generic interpreter: activities are named `stepId#iteration`, and the workflow
is registered as `name@version`.

- **Boundary:** never query the engine's `cluster_*` tables.
- **Tests:** a workflow runs to completion on in-memory SQLite
  (`@effect/sql-sqlite-node`), under `it.live` because the engine polls on the
  clock.
