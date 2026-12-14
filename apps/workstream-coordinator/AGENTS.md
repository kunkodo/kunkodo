# AGENTS.md: `@kunkodo/workstream-coordinator`

## This package

`@kunkodo/workstream-coordinator` (`apps/workstream-coordinator`): The shared
service holding workstreams; licensed FSL-1.1-ALv2, not Apache-2.0.

`src/main.ts` runs `CoordinatorLive` with `NodeRuntime.runMain`. It serves
`CoordinatorRpcs` at `/rpc/client` and `AgentManagerCoordinatorRpcs` at
`/rpc/agent-manager`, both over WebSocket. Its store is SQLite now and Postgres
for teams (decision 0020), so migrations (`src/migrations.ts`) must stay
dialect-portable: TEXT ids and JSON, and the generic `Migrator.make`. The `Feed`
handler is a stub. Tests run the migrations on SQLite and on PGlite
(`@effect/sql-pglite`) and cover the RPC handlers with `RpcTest`. This directory
is under the FSL (see `LICENSE`).

## Effect

This package is written in **Effect 4**, pinned exactly at **`effect@4.2.1`**.
Every `@effect/*` package uses the same version. Don't change versions as part
of other work.

Before writing or changing Effect code, read
[`.agents/rules/effect.md`](../../.agents/rules/effect.md): the idiom set,
per-idiom rules, the 4.2.1 surprises and the Effect 3 to 4 name table.

### Effect 4 is not Effect 3

Most training data is Effect 3, and many APIs were renamed, moved or removed
in 4. **Do not trust your memory of an API name or signature.** Check every
import and signature against the local source of the pinned version, at
`.reference/effect/` in the repo root:

1. `LLMS.md`: the recommended patterns.
2. `ai-docs/src/`: worked, compiling examples by topic.
3. `MIGRATION.md` and `migration/`: what changed from 3, including the full
   rename map in `migration/v3-to-v4.md`.
4. `packages/effect/src/`: the source and JSDoc. Check the `@stability` tag of
   any module you use.

`.reference/effect/` is a checkout of Effect-TS/effect at tag `effect@4.2.1`,
created by the repo's setup script (`pnpm setup:effect-reference`). It is not
committed. If it is missing, run the script; don't fall back to memory or to
documentation online. The installed types in `node_modules/effect` are a second
check.

If you catch yourself using an Effect 3 name (`Context.Tag`, `Effect.catchAll`,
`Effect.fork`, `Layer.scoped`, `Schema.decodeUnknown`, `it.scoped` …), look up
its replacement in the name table in `.agents/rules/effect.md` or in
`migration/v3-to-v4.md`.

### Stay inside the idiom set

Use only the idioms listed in `.agents/rules/effect.md`: `Effect.gen`/
`Effect.fn`, typed errors with `Schema.TaggedError`, services and layers, scoped
resources, fibers with `FiberMap`/`FiberSet`/`FiberHandle`, `Stream`, `Schema`,
`Config`, and running at the edge.

Any Effect API outside that set must be justified in the PR description: what it
is, why the idiom set doesn't cover the case, and a link to where you checked it
in `.reference/effect/`.

### Tests

Test Effect code with Vitest and `@effect/vitest` (`it.effect`, `layer`),
providing fake layers for services instead of real processes, databases or
network. Use `TestClock` rather than real waits.
