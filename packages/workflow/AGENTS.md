# AGENTS.md: `@kunkodo/workflow`

`@kunkodo/workflow` (`packages/workflow`): the durable workflow engine wiring
and the data-workflow interpreter.

It owns `effect/workflow` and `effect/cluster` (decision 0023).
`WorkflowEngine.layer` uses Effect's single-runner wiring with a
`kunkodo_workflow` SQL message storage prefix. The app provides the `SqlClient`.
`DataWorkflow@1` interprets a pinned definition by calling the same step
functions a workflow written in code calls. Activities are named
`stepId#iteration`. Agent steps wait on a durable deferred for their turn. The
app provides what the steps do as services (`Steps.ts`): `AgentSteps`,
`OutsideWrites` and `RunProjection`.

- **Boundary:** never query the engine's `kunkodo_workflow_*` tables. Read the
  Agent Manager's run and step projection.
- **Tests:** use `it.live` with SQLite when running the engine, which polls on
  the clock. The Agent Manager exercises recovery on a SQLite file with fake
  agents.
