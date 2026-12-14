# Effect rules

Rules for writing Effect code in this repo.

## The rule

- Use only these idioms without comment:
  - `Effect.gen`, `Effect.fn`, `Effect.fnUntraced`
  - typed errors: `Schema.TaggedError`, `catchTag`/`catchTags`/`catch`,
    `mapError`, `orDie`, `Effect.tryPromise`/`Effect.try`
  - services and layers: `Context.Service`, `Layer`
  - scoped resources: `Scope`, `Effect.acquireRelease`, `Effect.addFinalizer`,
    `Effect.scoped`
  - fibers: `forkChild`, `forkScoped`, `forkIn`, `Fiber.join`,
    `Fiber.interrupt`, `FiberMap`, `FiberSet`, `FiberHandle`
  - `Stream`
  - `Schema`
  - `Config`
  - running at the edge: `NodeRuntime.runMain`, `Layer.launch`, `ManagedRuntime`
  - testing: `@effect/vitest`
- Any other Effect API needs a one-line reason in the PR description, with the
  path in `.reference/effect/` where you checked it.

## Version

- `effect` is pinned exactly, at the version in `package.json`. Every
  `@effect/*` package uses the same version.
- Don't change versions as part of other work.

## Looking up APIs

Never recall an Effect API name or signature from memory. Most training data is
Effect 3, and 4 renamed, moved or removed much of it. Check in
`.reference/effect/` (Effect-TS/effect at the tag of the version pinned in
`package.json`), in this order:

1. `LLMS.md`
2. `ai-docs/src/` (compiling examples by topic)
3. `MIGRATION.md` and `migration/` (`migration/v3-to-v4.md` is the full rename
   map)
4. `packages/effect/src/` (source and JSDoc; note each module's `@stability`
   tag)

`node_modules/effect` type definitions are a second check. Never fall back to
online docs.

## Per idiom

### `Effect.gen` / `Effect.fn`

- Do: `Effect.fn("Name")(function*() { … })` for reusable functions;
  `Effect.gen` inline. `Effect.fnUntraced` for hot paths.
- Do: `yield*`, never `yield`.
- Do: `return yield* new SomeError(…)` to fail.
- Do: add behaviour as extra `Effect.fn` arguments, not `.pipe` on the function.
- Don't: call promise APIs bare inside a generator. Wrap with
  `Effect.tryPromise`.
- Don't: `throw`. It becomes a defect.
- Don't: write a function that only returns `Effect.gen`. Use `Effect.fn`.

### Typed errors

- Do: every expected error is a `Schema.TaggedError` (not `Schema.Error`, not
  `Data.TaggedError`, not a plain `Error` or string).
- Do: handle by tag (`catchTag`, `catchTags`). Use `catch` only when every error
  really gets the same handling.
- Do: `Effect.tryPromise({ try: (signal) => …, catch })` for promise APIs,
  passing `signal` through when the API accepts one.
- Don't: `Effect.promise` for anything that can reject.
- Don't: `orDie` on expected failures (network, input). Only for bugs.
- Don't: `Effect.ignore` or `catch(() => Effect.void)` without a comment saying
  why. Prefer `Effect.ignore({ log: true })`.
- Don't: use `catchCause` except for edge-of-program logging.
- Note: typed handlers skip any cause that contains a defect.

### Services and layers

- Do: define services with `Context.Service<Self, Shape>()(id)`, where `id` is
  `"kunkodo/<package>/<Name>"`.
- Do: main layer is `static readonly layer`; variants `layerTest`,
  `layerMemory`, `layerNoDeps`. Build with `Service.of({ … })`.
- Do: service methods return Effects and use `Effect.fn("Service.method")`.
- Do: `const s = yield* Service` rather than `Service.use(…)`.
- Do: compose layers, then `Effect.provide` once at the edge.
- Don't: provide layers mid-program (sibling provides build separate instances).
- Don't: module-level singletons where a service belongs.

```ts
import { Context, Effect, Layer, Schema } from "effect"

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  id: Schema.String
}) {}

export class Store extends Context.Service<
  Store,
  {
    get(id: string): Effect.Effect<string, NotFound>
  }
>()("kunkodo/<package>/Store") {
  static readonly layer = Layer.effect(
    Store,
    Effect.gen(function* () {
      const rows = new Map<string, string>()
      const get = Effect.fn("Store.get")(function* (id: string) {
        const row = rows.get(id)
        if (row === undefined) return yield* new NotFound({ id })
        return row
      })
      return Store.of({ get })
    })
  )
}
```

### Scoped resources

- Do: acquire anything that needs cleanup with `Effect.acquireRelease`
  (processes, handles, sockets, listeners).
- Do: make release infallible, and bound slow release with `Effect.timeout`.
- Do: put `Effect.scoped` where the resource's use ends.
- Don't: acquire, then register cleanup on a later line.
- Don't: `orDie` inside a release.
- Don't: wrap a function that returns a resource in `Effect.scoped`.

### Fibers and `FiberMap`

- Do: give every fork an owner: `forkChild` (joined by the parent), `forkScoped`
  (service lifetime), or a `FiberMap`/`FiberSet`/`FiberHandle`.
- Do: `FiberMap` for per-key work (one fiber per session id). `FiberMap.remove`
  to cancel.
- Do: observe each fiber's result (`Fiber.join`, or the owner does).
- Don't: `Effect.forkDetach` without a reason in the PR.
- Don't: `forkChild` for work that must outlive the current call.
- Don't: hold fibers in a hand-rolled `Map`.

### `Stream`

- Do: `Stream.fromAsyncIterable(iterable, onError)` for async iterables;
  `Stream.toAsyncIterable` only at a non-Effect edge.
- Do: create sources that start work on creation inside
  `Stream.unwrap(Effect.gen(…))` with `acquireRelease`.
- Do: `runForEach` for live or unbounded streams.
- Don't: `runCollect` a stream that may not end.
- Don't: convert to a promise or array mid-program.

### `Schema`

- Do: a schema for every wire format: RPC, stdio, JSON in SQL TEXT columns,
  config files, errors. No Zod.
- Do: derive types: `type X = typeof X.Type`.
- Do: `Schema.decodeUnknownEffect` for untrusted input in Effect code;
  `Schema.fromJsonString(S)` for JSON strings.
- Don't: `JSON.parse(…) as T`, casts or hand-written type guards.
- Don't: `decodeUnknownSync` inside Effect code.

### SQL

- Do: query through `SqlSchema` (from `effect/sql`): `findAll`, `findOne`,
  `findOneOption`, `findNonEmpty` or `void`, with a `Request` and a `Result`
  schema, so every row is decoded.
- Don't: type rows with a type parameter (`` sql<{ id: string }>`…` ``). It
  asserts a shape without checking it.

### `Config`

- Do: read configuration with `Config.*`, usually while building a layer.
- Do: `Config.Redacted` for secrets.
- Don't: read `process.env` directly.

### Running at the edge

- Do: `NodeRuntime.runMain(Layer.launch(…))` for process entry points.
- Do: one `ManagedRuntime` per app for non-Effect callers (React, TanStack DB).
  Bridge with `runtime.runPromise(effect, { signal })` and return a cleanup that
  aborts. Call `dispose()` on teardown.
- Don't: `Effect.runPromise`/`runFork`/`runSync` anywhere else. It escapes
  interruption and services.

### Testing

- Do: Vitest with `@effect/vitest`: `it.effect`, and `layer(…)` for a shared
  layer per block.
- Do: provide fake layers (`Layer.succeed(Service, Service.of({ … }))`) instead
  of real processes, databases or network.
- Do: `TestClock.adjust` (from `effect/testing`) instead of real waits.
- Do: check failures with `Effect.flip`, then assert on the error.
- Don't: `Effect.runPromise` inside a plain `it(…)`.
- Don't: compare `Exit` values with `deepStrictEqual`.

## Effect 4 surprises

Verified against the version pinned in `package.json`:

- `FiberMap.run` starts its fiber immediately by default. `forkChild`,
  `forkScoped`, `forkIn` and `forkDetach` defer the start. Pass
  `{ startImmediately }` when the order matters.
- `Effect.ignore` discards typed failures silently unless given `{ log: true }`.
- A failure raised inside `Effect.fn` carries a stack-trace annotation on its
  `Cause`, so `deepStrictEqual` against `Exit.fail(…)` fails. Use `Effect.flip`.
- `runPromise` rejects with the typed error instance itself, not a wrapper.
- `it.effect` already provides a `Scope`. There is no `it.scoped`.
- `Layer.scoped` is gone. `Layer.effect` handles scoped resources.
- `Schema.Error` also exists (untagged). Use `Schema.TaggedError`.
- `@effect/platform-node` (including `NodeRuntime.runMain`) is
  `@stability unstable`, like every package outside `effect`.

## Effect 3 to 4 names

Wrong in Effect 4; most fail to compile. The full map is
`.reference/effect/migration/v3-to-v4.md`.

| Effect 3                                                            | Effect 4                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `Context.Tag`, `Context.GenericTag`, `Effect.Tag`, `Effect.Service` | `Context.Service`                                                        |
| `Layer.scoped`, `Layer.scopedDiscard`                               | `Layer.effect`, `Layer.effectDiscard`                                    |
| `Effect.catchAll`, `catchAllCause`, `catchAllDefect`                | `Effect.catch`, `catchCause`, `catchDefect`                              |
| `Effect.catchSome`                                                  | `Effect.catchFilter`                                                     |
| `Effect.either`, `Either`                                           | `Effect.result`, `Result`                                                |
| `Effect.orElse(() => x)`                                            | `Effect.catch(() => x)`                                                  |
| `Effect.fork`, `Effect.forkDaemon`                                  | `Effect.forkChild`, `Effect.forkDetach`                                  |
| `yield* fiber`, `yield* ref`, `yield* deferred`                     | `Fiber.join`, `Ref.get`, `Deferred.await`                                |
| `yield* someOption`                                                 | `yield* Effect.fromOption(someOption)`                                   |
| `Effect.async`                                                      | `Effect.callback`                                                        |
| `Effect.zipRight`                                                   | `Effect.andThen`                                                         |
| `Effect.tapErrorCause`                                              | `Effect.tapCause`                                                        |
| `Effect.timeoutFail`                                                | `Effect.timeoutOrElse`                                                   |
| `Effect.acquireReleaseInterruptible`                                | `Effect.acquireRelease(…, …, { interruptible: true })`                   |
| `Effect.runtime`, `Runtime.runFork`                                 | `Effect.context` with `Effect.runForkWith`; `ManagedRuntime` at the edge |
| `Scope.extend`                                                      | `Scope.provide`                                                          |
| `FiberRef`                                                          | `Context.Reference` / `References`                                       |
| `Cause.isFailure`, `Cause.failureOption`                            | `Cause.hasFails`, `Cause.findErrorOption`                                |
| `*Exception` errors (`NoSuchElementException`)                      | `*Error` (`NoSuchElementError`)                                          |
| `@effect/schema`                                                    | `Schema` from `effect`                                                   |
| `Schema.decodeUnknown`, `Schema.parseJson`                          | `Schema.decodeUnknownEffect`, `Schema.fromJsonString`                    |
| `Schema.Union(a, b)`, `Schema.Literal(a, b)`                        | `Schema.Union([a, b])`, `Schema.Literals([a, b])`                        |
| `@effect/platform`, `@effect/rpc`, `@effect/sql`, `@effect/cluster` | `effect/http`, `effect/rpc`, `effect/sql`, `effect/cluster`              |
| `effect/unstable/…` imports                                         | `effect/…` (the `unstable` segment was dropped)                          |
| `Stream.toAsyncIterableRuntime`                                     | `Stream.toAsyncIterableWith`                                             |
| `it.scoped`                                                         | `it.effect` (already scoped)                                             |

## Domain modules

RPC (`effect/rpc`, `effect/socket`), MCP (`effect/ai`), SQL (`effect/sql` and
`@effect/sql-*`), workflows (`effect/workflow`, `effect/cluster`) and reactivity
(`effect/reactivity`) are all `@stability unstable`.

- Keep each module behind a service in the package that owns its domain
  (`packages/protocol` for RPC groups, `packages/workflow` for the engine), so
  an upgrade touches one place.
- Read the matching `ai-docs/` examples first (`40_sql`, `50_http-client`,
  `51_http-server`, `60_child-process`, `80_cluster`), then the module source.
- Never query the workflow engine's `cluster_*` tables. Read the projection
  table (decision 0023).
