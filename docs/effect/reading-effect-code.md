# Reading Effect code

A guide to reading and reviewing Kunkodo's Effect code, for a TypeScript
engineer who knows promises, React and TanStack well and is new to Effect. It
explains the mental model, then each idiom the project uses: what it is, what it
does at runtime, and what to watch for in review.

## 1. What agents are held to

Most Effect code here is written by coding agents. They work to the rules in
[`.agents/rules/effect.md`](../../.agents/rules/effect.md): a fixed set of
idioms (the ones this guide explains), `effect` pinned exactly at the version in
`package.json`, every API name checked against the local source in
`.reference/effect/` rather than recalled, and a one-line reason in the PR for
any Effect API outside the set. When a PR gives such a reason, it is yours to
accept or push back on.

Every code sample in this guide type-checks against the `effect` version pinned
in `package.json` with the repo's strict compiler settings. Runtime claims
(ordering, interruption) were checked by running them; see
[How this guide was verified](#how-this-guide-was-verified).

## 2. The mental model

### An Effect is a description, not a running task

A `Promise` starts running the moment you create it. An `Effect` does nothing
when you create it. It is a value that _describes_ a program: "read this file,
then parse it, and if parsing fails, do this instead". Nothing happens until
something _runs_ the description.

```ts
import { Effect } from "effect"

// Building the value runs nothing.
const greet = Effect.sync(() => console.log("hello"))

// Each run executes the description again: this prints "hello" twice.
await Effect.runPromise(greet)
await Effect.runPromise(greet)
```

Two consequences follow, and they explain most of what looks strange in Effect
code:

- **Effects are reusable.** Running the same Effect twice does the work twice. A
  promise, once settled, just hands back the same result.
- **Effects compose before anything happens.** Retry, timeout, "run this cleanup
  afterwards" and "provide this database" are all functions that take a
  description and return a bigger description. That is why so much code is
  `something.pipe(Effect.x, Effect.y)`: each step wraps the one before.

### The three type parameters

An `Effect<A, E, R>` says three things:

| Parameter | Meaning                                           | Promise analogue                              |
| --------- | ------------------------------------------------- | --------------------------------------------- |
| `A`       | The value it produces on success.                 | `Promise<A>`                                  |
| `E`       | The errors it can fail with, as a union of types. | None: a promise rejects with `unknown`.       |
| `R`       | The services it needs before it can run.          | None: dependencies are imported or passed in. |

`E` and `R` default to `never`, meaning "can't fail" and "needs nothing". An
Effect can only be run once `R` is `never`: every service it needs has been
provided. The compiler enforces that.

```ts
import { Context, Effect, Schema } from "effect"

class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  {
    sessionId: Schema.String
  }
) {}

interface Session {
  readonly id: string
  readonly cwd: string
}

class SessionStore extends Context.Service<
  SessionStore,
  {
    get(id: string): Effect.Effect<Session, SessionNotFound>
  }
>()("kunkodo/SessionStore") {}

//      ┌─── Effect<Session, SessionNotFound, SessionStore>
//      ▼
export const loadSession = (id: string) =>
  Effect.gen(function* () {
    const store = yield* SessionStore
    return yield* store.get(id)
  })
```

Read that type as: "produces a `Session`, can fail with `SessionNotFound`, and
needs a `SessionStore` to run."

### Running: the runtime and fibers

To run an Effect, you hand it to a **runtime**, which executes it on a
**fiber**. A fiber is Effect's unit of concurrency: a lightweight thread of
execution managed by Effect, on top of JavaScript's single event loop. It is not
an OS thread. Thousands of fibers are cheap.

Effects are only run at the edges of the program: the process entry point
(`NodeRuntime.runMain`), a request handler, a React effect. Everything in
between is Effects composing Effects, with no `run*` calls. See
[Running a program at the edge](#39-running-a-program-at-the-edge).

### Fibers compared with promises

|                      | Promise                             | Fiber                                                                                                  |
| -------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Starts               | On creation.                        | When an Effect is run or forked.                                                                       |
| Can be stopped       | No. You can only ignore the result. | Yes: interrupted.                                                                                      |
| Cleanup when stopped | Whatever you wired by hand.         | Its finalizers run, in order, before it reports that it has stopped.                                   |
| Parent and child     | No relationship.                    | A child fiber is interrupted when its parent finishes (unless it was forked into a scope or detached). |
| Result               | Value or `unknown` rejection.       | An `Exit`: success with `A`, or failure with a `Cause` (typed errors, defects and interruptions).      |

### Interruption is cancellation that cleans up

"Cancelling" a promise with an `AbortSignal` is a request that the code inside
may or may not honour, and cleanup is up to you. **Interrupting** a fiber is
built into the runtime:

1. The fiber stops at its next suspension point (a `yield*` that waits on
   something: a sleep, I/O, another fiber).
2. Every finalizer registered on the way, such as `acquireRelease` releases,
   `addFinalizer`, `ensuring` and `onInterrupt`, runs in reverse order.
3. Only then does the fiber report that it has ended, with an `Exit` whose cause
   is an interruption.

`Fiber.interrupt(fiber)` waits for step 3, so after it returns, the cleanup has
finished. This is the property decision 0016 relied on: "cancelled means every
process is gone" holds because of the runtime, not because each call site
remembered to clean up.

Interruption is cooperative. Code inside an uninterruptible region (resource
acquisition is one by default) finishes that region first. A synchronous loop
that never yields cannot be interrupted, just as a busy loop blocks a promise.

### How it maps to what you know

| You write in async/await          | You read in Effect                                                        |
| --------------------------------- | ------------------------------------------------------------------------- |
| `async function f() { … }`        | `Effect.fn("f")(function*() { … })` or `Effect.gen(function*() { … })`    |
| `await x`                         | `yield* x`                                                                |
| `throw new NotFound()`            | `return yield* new NotFound()` (typed failure)                            |
| `try { … } catch (e) { … }`       | `.pipe(Effect.catchTag("NotFound", …))`                                   |
| `try { … } finally { … }`         | `Effect.ensuring` or `Effect.acquireRelease`                              |
| `fetch(url, { signal })`          | `Effect.tryPromise((signal) => fetch(url, { signal }))`                   |
| `const p = work(); … await p`     | `const fiber = yield* Effect.forkChild(work); … yield* Fiber.join(fiber)` |
| `controller.abort()`              | `yield* Fiber.interrupt(fiber)`                                           |
| `Promise.all([a, b])`             | `Effect.all([a, b], { concurrency: "unbounded" })`                        |
| `for await (const x of iterable)` | `Stream.runForEach(stream, (x) => …)`                                     |
| A module-level singleton          | A service provided by a `Layer`                                           |
| `process.env.PORT`                | `yield* Config.Port("PORT")`                                              |
| `zod.parse(json)`                 | `Schema.decodeUnknownEffect(schema)(json)`                                |

One more difference matters for review. In `Promise.all`, if one promise
rejects, the others keep running. In `Effect.all` with concurrency, if one
fails, the others are interrupted and their finalizers run.

## 3. The idioms

Each idiom lists what it is, what it does at runtime, an example, the
async/await or TanStack analogue where there is one, and what to watch for when
reviewing it.

### 3.1 `Effect.gen` and `Effect.fn`

**What it is.** Generator functions used as `async`/`await` for Effects.
`yield*` plays the role of `await`: it runs an Effect and gives you its value.
If that Effect fails, the generator stops there and the whole Effect fails with
the same error, exactly as an `await` on a rejected promise jumps out of an
`async` function.

- `Effect.gen(function*() { … })` creates an Effect inline.
- `Effect.fn("name")(function*(args) { … })` creates a reusable function that
  returns an Effect, and names it for tracing and stack traces.
  `Effect.fnUntraced` is the same without the tracing span, for hot paths.

**At runtime.** The generator body does not run when `Effect.gen` is called. It
runs each time the resulting Effect is run, one `yield*` at a time, on the fiber
that runs it. Each `yield*` is a point where the fiber can be interrupted.

```ts
import { Context, Effect, Schema } from "effect"

class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  {
    sessionId: Schema.String
  }
) {}

interface Session {
  readonly id: string
  readonly status: "running" | "stopped"
}

class SessionStore extends Context.Service<
  SessionStore,
  {
    get(id: string): Effect.Effect<Session, SessionNotFound>
    save(session: Session): Effect.Effect<void>
  }
>()("kunkodo/SessionStore") {}

// A reusable function: Effect.fn names it for traces and stack frames.
export const stopSession = Effect.fn("stopSession")(function* (id: string) {
  const store = yield* SessionStore // get a service
  const session = yield* store.get(id) // run an effect, get its value
  if (session.status === "stopped") {
    return session
  }
  const stopped: Session = { ...session, status: "stopped" }
  yield* store.save(stopped)
  yield* Effect.logInfo("Stopped session", { id })
  return stopped
})

// The same logic with async/await, for comparison.
interface PromiseStore {
  get(id: string): Promise<Session>
  save(session: Session): Promise<void>
}
export async function stopSessionAsync(store: PromiseStore, id: string) {
  const session = await store.get(id)
  if (session.status === "stopped") {
    return session
  }
  const stopped: Session = { ...session, status: "stopped" }
  await store.save(stopped)
  console.info("Stopped session", { id })
  return stopped
}
```

`stopSession`'s type is inferred as
`(id: string) => Effect<Session, SessionNotFound, SessionStore>`. The service it
uses and the error it can raise show up in the type without being written down.

**Behaviour added around a function** goes in `.pipe(...)` on an Effect, or as
extra arguments to `Effect.fn` (not `.pipe` on the function):
`Effect.fn("name")(function*() { … }, Effect.timeout("5 seconds"))`.

**What to watch for in review**

- **`yield` without the star.** `yield effect` hands the Effect object over
  without running it; the line silently does nothing.
- **A bare promise call inside a generator.** It starts work Effect can't see,
  interrupt or type. It should be wrapped in `Effect.tryPromise` (3.2).
- **`throw` inside a generator or `Effect.sync`.** It becomes a _defect_ (3.2),
  not a typed error, so typed handlers won't catch it.
- **`yield* new SomeError(…)` without `return`.** It still fails at runtime, but
  TypeScript treats the code after it as reachable, which can hide a wrong type.

### 3.2 Typed errors

**What it is.** Expected failures are values in the `E` type parameter, not
thrown exceptions. Each error is a class made with `Schema.TaggedError`, which
gives it a `_tag` string to match on and a schema so it can cross the wire (RPC
errors are typed end to end).

Effect separates two kinds of failure, and the distinction matters when reading
code:

- **A failure** (typed error) is expected and in the type: `SessionNotFound`,
  `WorkspaceBusy`. Callers are expected to handle it.
- **A defect** is a bug or an impossible state: a thrown exception, a `null`
  dereference, `Effect.die(…)`, or an error the code chose to treat as fatal
  with `Effect.orDie`. It is not in the type. Typed handlers (`catch`,
  `catchTag`, `mapError`) do not see it. It travels up to the edge of the
  program and is logged there, unless something explicitly handles the whole
  `Cause` (`Effect.catchCause`).
- **An interruption** is the third possibility: the fiber was stopped. It is not
  an error either.

**At runtime.** When an Effect fails, the rest of the generator is skipped and
the failure propagates outwards, like a rejected `await`. Finalizers still run
on the way out. A `catch*` operator stops the propagation and runs its handler
instead. If a cause contains both a typed error and a defect (say a release step
crashed during a failure), the typed handlers skip it and the whole thing is
treated as a defect.

```ts
import { Effect, Schema } from "effect"

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  {
    sessionId: Schema.String
  }
) {}

export class WorkspaceBusy extends Schema.TaggedError<WorkspaceBusy>()(
  "WorkspaceBusy",
  {
    cwd: Schema.String,
    heldBy: Schema.String
  }
) {}

export class StartFailed extends Schema.TaggedError<StartFailed>()(
  "StartFailed",
  {
    sessionId: Schema.String,
    cause: Schema.Defect()
  }
) {}

declare const findSession: (
  id: string
) => Effect.Effect<{ readonly cwd: string }, SessionNotFound>
declare const lockWorkspace: (cwd: string) => Effect.Effect<void, WorkspaceBusy>
declare const spawnAgent: (cwd: string, signal: AbortSignal) => Promise<number>

//      ┌─── Effect<number, SessionNotFound | WorkspaceBusy | StartFailed>
//      ▼
export const startSession = Effect.fn("startSession")(function* (id: string) {
  const session = yield* findSession(id)
  yield* lockWorkspace(session.cwd)
  if (session.cwd === "/") {
    // Fail with a typed error: yield it, and return so TypeScript knows
    // the function stops here.
    return yield* new StartFailed({
      sessionId: id,
      cause: "refusing to run in /"
    })
  }
  // Wrap a promise API. A rejection becomes a typed StartFailed. The signal is
  // aborted if this fiber is interrupted.
  return yield* Effect.tryPromise({
    try: (signal) => spawnAgent(session.cwd, signal),
    catch: (cause) => new StartFailed({ sessionId: id, cause })
  })
})

//      ┌─── Effect<number | null, StartFailed>
//      ▼
export const startOrSkip = (id: string) =>
  startSession(id).pipe(
    // Handle one error by tag; it leaves the error type.
    Effect.catchTag("SessionNotFound", () => Effect.succeed(null)),
    // Turn another into a different error.
    Effect.catchTag("WorkspaceBusy", (error) =>
      Effect.fail(
        new StartFailed({
          sessionId: id,
          cause: `workspace held by ${error.heldBy}`
        })
      )
    )
  )

// mapError changes the error without recovering.
//      ┌─── Effect<number, StartFailed>
//      ▼
export const startStrict = (id: string) =>
  startSession(id).pipe(
    Effect.mapError((error) =>
      error._tag === "StartFailed"
        ? error
        : new StartFailed({ sessionId: id, cause: error })
    )
  )

// orDie: "this can't fail unless there's a bug". The error leaves the type
// and becomes a defect if it ever happens.
//      ┌─── Effect<{ readonly cwd: string }, never>
//      ▼
export const mustExist = (id: string) => findSession(id).pipe(Effect.orDie)
```

The operators, in the order you'll meet them:

| Operator                             | Does                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `Effect.catchTag("Tag", h)`          | Handles one error type (or an array of tags). Removes it from `E`.                                                |
| `Effect.catchTags({ A: h1, B: h2 })` | Handles several by tag.                                                                                           |
| `Effect.catch(h)`                    | Handles every typed error.                                                                                        |
| `Effect.mapError(f)`                 | Replaces the error. Does not recover.                                                                             |
| `Effect.orDie`                       | Turns typed errors into defects. Appropriate only when failure means a bug.                                       |
| `Effect.tryPromise({ try, catch })`  | Wraps a promise API; `catch` maps the rejection. `try` receives an `AbortSignal` that is aborted on interruption. |
| `Effect.try({ try, catch })`         | Same for synchronous code that throws.                                                                            |
| `Effect.catchCause(h)`               | Handles everything, defects and interruptions included. Edge-of-program logging only.                             |

**What to watch for in review**

- **Failures swallowed.** `Effect.ignore` turns any typed failure into success,
  silently unless written `Effect.ignore({ log: true })`.
  `Effect.catch(() => Effect.void)` does the same. Each needs a reason.
- **`catch` where `catchTag` was meant.** `Effect.catch` handles every error
  type, including ones added to the function later.
- **`orDie` on something that genuinely fails** (network, user input). It turns
  an expected condition into a crash.
- **`Effect.promise` around something that can reject.** A rejection becomes a
  defect. `Effect.tryPromise` is the right wrapper.
- **Errors that aren't `Schema.TaggedError`** (plain `Error` subclasses,
  strings). They can't be matched by tag or sent over RPC.
- **Code that expects `catchTag` to see through a defect.** In Effect 4, every
  typed handler skips a cause that also contains a defect.

### 3.3 Services and layers

**What it is.** A _service_ is an interface the program depends on, such as
`SessionStore` or `Clock`, declared with `Context.Service`. The class is both
the TypeScript type and the key used to look the service up at runtime. A
_layer_ (`Layer`) is a recipe for building an implementation of one or more
services, possibly from other services.

Code asks for a service with `yield* SessionStore`. That puts `SessionStore` in
the Effect's `R` type. Somewhere near the edge, a layer is _provided_, which
satisfies the requirement. Until every requirement is provided, the program
doesn't type-check as runnable.

**Why we use it.** It is dependency injection the compiler checks. The same code
runs against a real SQLite store in production and an in-memory fake in tests.
You swap the layer, not the code (see 3.10).

**At runtime.**

- Providing a layer builds it the first time it's needed, then shares the
  instance. A layer referenced from several places in one graph is built once.
- A layer can acquire resources (see 3.4). They're released when whatever the
  layer was provided to finishes: the program, the test, or the `ManagedRuntime`
  on `dispose()`. Layers are released in reverse order of construction, so a
  service is torn down before the services it depends on.
- Building a layer can fail; that failure becomes the program's failure.

```ts
import { Context, Effect, Layer, Schema } from "effect"

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  {
    sessionId: Schema.String
  }
) {}

export interface Session {
  readonly id: string
  readonly prompt: string
}

// 1. The interface: a class that is both the type and the lookup key.
export class SessionStore extends Context.Service<
  SessionStore,
  {
    get(id: string): Effect.Effect<Session, SessionNotFound>
    put(session: Session): Effect.Effect<void>
  }
>()("kunkodo/agent-manager/SessionStore") {
  // 2. An implementation, as a Layer. Building it may itself be effectful.
  static readonly layerMemory = Layer.effect(
    SessionStore,
    Effect.gen(function* () {
      const sessions = new Map<string, Session>()
      yield* Effect.logDebug("In-memory session store ready")
      return SessionStore.of({
        get: (id) => {
          const session = sessions.get(id)
          return session === undefined
            ? Effect.fail(new SessionNotFound({ sessionId: id }))
            : Effect.succeed(session)
        },
        put: (session) =>
          Effect.sync(() => void sessions.set(session.id, session))
      })
    })
  )
}

export class Clock extends Context.Service<
  Clock,
  {
    readonly now: Effect.Effect<number>
  }
>()("kunkodo/agent-manager/Clock") {
  static readonly layer = Layer.succeed(
    Clock,
    Clock.of({ now: Effect.sync(() => Date.now()) })
  )
}

// 3. A service that depends on other services.
export class Sessions extends Context.Service<
  Sessions,
  {
    create(id: string, prompt: string): Effect.Effect<Session>
  }
>()("kunkodo/agent-manager/Sessions") {
  // Needs SessionStore and Clock to build: Layer<Sessions, never, SessionStore | Clock>
  static readonly layerNoDeps = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const store = yield* SessionStore
      const clock = yield* Clock
      return Sessions.of({
        create: Effect.fn("Sessions.create")(function* (
          id: string,
          prompt: string
        ) {
          const session = { id, prompt }
          yield* store.put(session)
          yield* Effect.logInfo("Created session", { id, at: yield* clock.now })
          return session
        })
      })
    })
  )

  // Dependencies wired in: Layer<Sessions>
  static readonly layer = Sessions.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(SessionStore.layerMemory, Clock.layer))
  )
}

// 4. A program states what it needs in its type...
//      ┌─── Effect<Session, SessionNotFound, Sessions | SessionStore>
//      ▼
const program = Effect.gen(function* () {
  const sessions = yield* Sessions
  const store = yield* SessionStore
  yield* sessions.create("s1", "fix the tests")
  return yield* store.get("s1")
})

// 5. ...and providing a layer removes the requirement.
//      ┌─── Effect<Session, SessionNotFound, never>
//      ▼
export const runnable = program.pipe(
  Effect.provide(
    Sessions.layerNoDeps.pipe(
      Layer.provideMerge(Layer.mergeAll(SessionStore.layerMemory, Clock.layer))
    )
  )
)
```

The layer vocabulary:

| Function                        | Does                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `Layer.effect(Service, effect)` | Builds the service by running an Effect. May acquire resources.                  |
| `Layer.succeed(Service, value)` | A ready-made value. Common for fakes.                                            |
| `Layer.effectDiscard(effect)`   | A layer with no service, run for its side effects (a server, a background loop). |
| `Layer.provide(dep)`            | Feeds `dep` into a layer's requirements, and hides `dep` from the outside.       |
| `Layer.provideMerge(dep)`       | Same, but also exposes `dep`'s services.                                         |
| `Layer.mergeAll(a, b, …)`       | Combines independent layers.                                                     |
| `Effect.provide(layer)`         | Satisfies a program's requirements with a layer.                                 |

**Conventions you'll see.** Service ids are `"kunkodo/<package>/<Name>"`. The
main layer is a static called `layer`; variants are `layerTest`, `layerMemory`,
`layerNoDeps`, and so on. Implementations are built with `Service.of({ … })`.
Service methods return Effects and use `Effect.fn("Service.method")`.

**What to watch for in review**

- **`Effect.provide` in the middle of the program.** Two sibling provides of the
  same layer build two separate instances (two connection pools, two caches).
  Nested provides reuse what an outer one built, but providing mid-program still
  hides dependencies from the type. Layers should be composed and provided once,
  at the edge.
- **Module-level singletons** (a `db` exported from a module) where a service
  belongs. They can't be swapped in tests and nothing manages their lifetime.
- **`Service.use((s) => …)`** is valid, but `yield* Service` keeps the
  dependency visible; heavy use of `use` makes dependencies harder to see.

### 3.4 Scoped resources

**What it is.** A _scope_ (`Scope`) is a bag of finalizers that are guaranteed
to run when the scope closes. A _resource_ is anything acquired with a matching
release: a child process, a file handle, a database connection, a signal
handler.

- `Effect.acquireRelease(acquire, release)` acquires, and registers `release` on
  the current scope in the same step.
- `Effect.addFinalizer((exit) => …)` registers a plain finalizer.
- `Effect.scoped(effect)` opens a scope, runs the effect, and closes the scope
  when the effect ends.

An Effect that needs a scope has `Scope` in its `R` type, like any other
service, so the compiler shows when a resource is being used without anything to
close it.

**At runtime.** This is the part to be precise about:

1. **Finalizers run when the scope closes, for any reason**: success, typed
   failure, defect, or interruption.
2. **They run in reverse order of registration** (last in, first out), one at a
   time. If A is acquired before B, B is released before A, so nothing is
   released while something acquired after it still depends on it.
3. **Each finalizer receives the `Exit`** of the scope (success or failure), so
   release can behave differently on failure.
4. **Acquisition is uninterruptible by default.** If an interruption arrives
   while `acquire` is running, `acquire` finishes, `release` runs, and the work
   after it is skipped. A resource is never half-acquired and leaked.
5. **Release runs uninterruptibly**, so it can't itself be cut short by a second
   interruption.
6. **Where the scope comes from decides when it closes.** `Effect.scoped` closes
   at the end of that block. Inside `Layer.effect`, resources belong to the
   layer and close when the layer is released. Inside a stream (3.6), they close
   when the stream ends. In `it.effect` tests (3.10), the test provides a scope
   that closes when the test ends.

```ts
import { Effect, Schema } from "effect"
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"

export class SpawnFailed extends Schema.TaggedError<SpawnFailed>()(
  "SpawnFailed",
  {
    command: Schema.String,
    cause: Schema.Defect()
  }
) {}

// A resource: acquire it, and register how to release it, in one step.
//      ┌─── Effect<ChildProcessWithoutNullStreams, SpawnFailed, Scope>
//      ▼
export const spawnProcess = (command: string, args: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => spawn(command, args, { stdio: "pipe" }),
      catch: (cause) => new SpawnFailed({ command, cause })
    }),
    // Release gets the resource and the Exit of the scope that is closing.
    (child, exit) =>
      Effect.sync(() => {
        if (child.exitCode === null) child.kill("SIGTERM")
      }).pipe(
        Effect.andThen(
          Effect.logDebug("Released process", { command, exit: exit._tag })
        )
      )
  )

declare const waitForExit: (
  child: ChildProcessWithoutNullStreams
) => Effect.Effect<number>

//      ┌─── Effect<number, SpawnFailed, never>
//      ▼
export const runTests = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* spawnProcess("node", ["server.js"])
    const runner = yield* spawnProcess("node", ["--test"])
    yield* Effect.addFinalizer(() => Effect.logInfo("Test run finished"))
    void server
    return yield* waitForExit(runner)
  })
)
// When the scoped block ends, for any reason, finalizers run in reverse:
//   1. log "Test run finished"
//   2. release runner
//   3. release server
```

The async/await analogue is nested `try … finally` blocks, or `await using` with
`AsyncDisposable`. The difference is that the scope's guarantees also hold when
the work is _interrupted_ from outside, which `finally` can't offer for a
promise nobody can stop.

**What to watch for in review**

- **Acquire and release as two separate steps.** A spawn followed later by
  `Effect.addFinalizer(() => kill(p))` leaks the process if an interruption
  lands between the two lines. It should be one `acquireRelease`.
- **A release step that can fail,** or one wrapped in `orDie`. A defect in a
  finalizer turns the whole exit into a defect.
- **`Effect.scoped` around a function that returns a resource.** The resource is
  closed before the caller gets it. The scope belongs where the use ends.
- **Slow release with no timeout.** A scope waits for every finalizer, so a
  release that waits on a process can hang shutdown.

### 3.5 Fibers and `FiberMap`

**What it is.** _Forking_ starts an Effect on a new fiber and returns a handle
(`Fiber`) at once, like calling an async function without awaiting it. You can
wait for the result with `Fiber.join` or stop it with `Fiber.interrupt`.

Who owns a forked fiber decides when it is stopped:

| Fork                             | Owner                            | Interrupted when                                           |
| -------------------------------- | -------------------------------- | ---------------------------------------------------------- |
| `Effect.forkChild(effect)`       | The current fiber.               | The parent fiber finishes.                                 |
| `Effect.forkScoped(effect)`      | The current `Scope`.             | The scope closes (for example, the layer is released).     |
| `Effect.forkIn(effect, scope)`   | A given scope.                   | That scope closes.                                         |
| `Effect.forkDetach(effect)`      | Nobody.                          | Never, automatically. **Needs a reason in review.**        |
| `FiberMap.run(map, key, effect)` | The map, which lives in a scope. | Its key is replaced or removed, or the map's scope closes. |

**At runtime.**

- `Effect.forkChild`, `forkScoped`, `forkIn` and `forkDetach` return _before_
  the new fiber starts (pass `{ startImmediately: true }` to change that).
  `FiberMap.run` is the other way round: by default it runs the new fiber until
  its first suspension before returning.
- `Fiber.join(fiber)` waits, then succeeds or fails with the fiber's result.
- `Fiber.interrupt(fiber)` interrupts and waits until the fiber's finalizers
  have finished.
- A forked fiber's failure doesn't affect anyone unless they `join` it.
  Unobserved failures of child fibers are easy to lose, which is why each fork
  should have an owner that looks at its result.

```ts
import { Effect, Fiber } from "effect"

declare const fetchIndex: Effect.Effect<ReadonlyArray<string>>
declare const warmCache: Effect.Effect<void>

export const program = Effect.gen(function* () {
  // Start work in the background. Returns at once with a handle.
  const warming = yield* Effect.forkChild(warmCache)

  const index = yield* fetchIndex

  // Wait for the background work and take its result (or its failure).
  yield* Fiber.join(warming)
  return index
})

declare const tailLogs: Effect.Effect<never>

export const withTimeout = Effect.gen(function* () {
  const tail = yield* Effect.forkChild(tailLogs)
  yield* Effect.sleep("5 seconds")
  // Stop it, and wait until its finalizers have finished.
  yield* Fiber.interrupt(tail)
})
```

**`FiberMap`** holds one running fiber per key. This is how the Agent Manager's
supervisor holds sessions: one fiber per session id.

- `FiberMap.make<K>()` creates the map in the current scope. When that scope
  closes, every fiber still in the map is interrupted, and the scope waits for
  their finalizers.
- `FiberMap.run(map, key, effect)` forks `effect` into the map under `key`. If
  the key already has a fiber, the old one is interrupted (without waiting for
  its cleanup) unless you pass `{ onlyIfMissing: true }`.
- When a fiber ends, for any reason, its entry is removed automatically.
- `FiberMap.remove(map, key)` interrupts that fiber and waits for its
  finalizers. `FiberMap.clear(map)` does the same for all of them.
- One fiber failing doesn't affect the others or the map.

```ts
import { Context, Effect, FiberMap, Layer, Schema } from "effect"

export class AlreadyRunning extends Schema.TaggedError<AlreadyRunning>()(
  "AlreadyRunning",
  {
    sessionId: Schema.String
  }
) {}

declare const runAgent: (
  sessionId: string,
  prompt: string
) => Effect.Effect<void>

export class Supervisor extends Context.Service<
  Supervisor,
  {
    start(
      sessionId: string,
      prompt: string
    ): Effect.Effect<void, AlreadyRunning>
    cancel(sessionId: string): Effect.Effect<void>
  }
>()("kunkodo/agent-manager/Supervisor") {
  static readonly layer = Layer.effect(
    Supervisor,
    Effect.gen(function* () {
      // One fiber per session id. The map lives in the layer's scope: when
      // the layer is released, every fiber still in it is interrupted.
      const sessions = yield* FiberMap.make<string>()

      const start = Effect.fn("Supervisor.start")(function* (
        sessionId: string,
        prompt: string
      ) {
        if (yield* FiberMap.has(sessions, sessionId)) {
          return yield* new AlreadyRunning({ sessionId })
        }
        // Fork runAgent into the map. The map, not the caller, owns the fiber,
        // and removes the entry when the fiber ends.
        yield* FiberMap.run(sessions, sessionId, runAgent(sessionId, prompt))
      })

      // Interrupts the fiber and waits for its finalizers (process cleanup).
      const cancel = (sessionId: string) => FiberMap.remove(sessions, sessionId)

      return Supervisor.of({ start, cancel })
    })
  )
}
```

If `runAgent` acquires its child process with `acquireRelease` inside its own
scope, then `cancel`, process shutdown and a crash of the supervisor all go
through the same path: interrupt the fiber, run its finalizers, kill the
process. Nothing has to remember to clean up.

The siblings: `FiberSet` is an unkeyed set of fibers with the same lifetime
rules, and `FiberHandle` holds at most one fiber. Both are in the idiom set.

**What to watch for in review**

- **Forks with no owner.** `Effect.forkDetach` creates work nothing will stop.
  Each fork should be `forkChild` (short-lived, joined by the parent),
  `forkScoped` (lives as long as the service), or go into a
  `FiberMap`/`FiberSet`.
- **`forkChild` for something meant to outlive the call.** A child is
  interrupted when its parent finishes, so a service method that starts a
  background loop with `forkChild` kills it as soon as the method returns.
- **Fibers held in a hand-rolled `Map<string, Fiber>`.** It won't remove
  finished entries or interrupt on shutdown; `FiberMap` does both.
- **A forked fiber whose result nobody looks at.** Its failure is lost.

### 3.6 `Stream`

**What it is.** A `Stream<A, E, R>` is a description of a sequence of values
over time, possibly infinite. It is to `Effect` what an async iterable is to a
promise, with the same three type parameters.

**At runtime.**

- **A stream is lazy.** Like an Effect, building it does nothing. It starts when
  you _run_ it with a `Stream.run*` function, which turns it into an Effect.
- **It is pull-based.** The consumer asks for the next element, and the producer
  does just enough work to supply it, as with `for await`. If the consumer is
  slow, the producer waits.
- **Stopping early cleans up.** When the consumer stops, whether because of
  `Stream.take(n)`, a failure, or interruption of the fiber running it, the
  stream's finalizers run. For `Stream.fromAsyncIterable`, that includes calling
  the iterator's `return()`, so an async generator's `finally` block runs.

```ts
import { Effect, Schema, Stream } from "effect"

export class OutputError extends Schema.TaggedError<OutputError>()(
  "OutputError",
  {
    cause: Schema.Defect()
  }
) {}

interface AgentMessage {
  readonly type: "text" | "tool_use" | "result"
  readonly text: string
}

// Some SDK hands us an async iterable.
declare const agentMessages: (prompt: string) => AsyncIterable<AgentMessage>

// Wrap it. A throw from the iterator becomes a typed OutputError.
//      ┌─── Stream<AgentMessage, OutputError>
//      ▼
export const messages = (prompt: string) =>
  Stream.fromAsyncIterable(
    agentMessages(prompt),
    (cause) => new OutputError({ cause })
  )

declare const persist: (text: string) => Effect.Effect<void>

// Transform it. Nothing runs yet: this is still a description.
export const texts = (prompt: string) =>
  messages(prompt).pipe(
    Stream.takeUntil((message) => message.type === "result"),
    Stream.filter((message) => message.type === "text"),
    Stream.map((message) => message.text)
  )

// Run it. runForEach pulls one element at a time and waits for the handler.
//      ┌─── Effect<void, OutputError>
//      ▼
export const saveTexts = (prompt: string) =>
  texts(prompt).pipe(Stream.runForEach(persist))

// Other ways to run one:
export const all = (prompt: string) => Stream.runCollect(texts(prompt)) // Effect<Array<string>, OutputError>
export const first = (prompt: string) => Stream.runHead(texts(prompt)) // Effect<Option<string>, OutputError>
```

**Relation to async iterables.**

- `Stream.fromAsyncIterable(iterable, onError)` wraps one. Note that
  `agentMessages(prompt)` above is called when `messages(prompt)` is called, not
  when the stream runs. If the source starts work on creation, wrap it in
  `Stream.unwrap(Effect.gen(…))` so it starts when the stream runs, and acquire
  it with `acquireRelease` there.
- `Stream.toAsyncIterable(stream)` goes the other way, for handing a stream to
  code that expects `for await`. Breaking out of the loop runs the stream's
  finalizers.

**Common operators.** `map`, `filter`, `mapEffect(f, { concurrency })`, `tap`,
`take`, `takeUntil`, `merge`, `catchTag`, `retry`, `grouped`, `groupedWithin`
(batching by count or time, used for coalescing agent output). Running:
`runForEach`, `runCollect`, `runDrain`, `runHead`, `runFold`.

**What to watch for in review**

- **`runCollect` on a stream that may not end** (a live feed). It never returns.
  `runForEach` is the right consumer.
- **A stream that is built but never run.** It does nothing, silently.
- **A source created eagerly.** In the example, `agentMessages(prompt)` starts
  when `messages(prompt)` is called. If creating the source starts work, it
  should be created inside `Stream.unwrap(Effect.gen(…))` with `acquireRelease`,
  so it starts when the stream runs and is cleaned up with it.
- **Converting to a promise or array mid-program** to use a familiar API.

### 3.7 `Schema`

**What it is.** A schema describes the shape of data once, and gives you: the
TypeScript type, a decoder that checks untrusted input and turns it into that
type, and an encoder that turns the type back into its wire form. It replaces
Zod (decision 0017). It is used for every wire format: RPC payloads,
stdin/stdout protocols, JSON in SQL TEXT columns, config files, and errors.

**At runtime.**

- **Decoding** (`unknown` → `Type`) validates and transforms. It fails with a
  `Schema.SchemaError` that says which field was wrong and why.
- **Encoding** (`Type` → `Encoded`) is the reverse. A schema can transform as
  well as check: `Schema.DateTimeUtcFromString` is a string on the wire and a
  `DateTime.Utc` in code. So `typeof S.Type` and `typeof S.Encoded` can differ.
- `Schema.fromJsonString(S)` composes `JSON.parse`/`JSON.stringify` with `S`.
  Invalid JSON is a decode failure like any other, not a thrown exception.
- Decoding is pure: no I/O, no services, unless a schema explicitly declares
  them.

```ts
import { Effect, Schema } from "effect"

// Describe the shape once.
export const StartCommand = Schema.Struct({
  type: Schema.Literal("start"),
  id: Schema.String,
  prompt: Schema.String,
  cwd: Schema.optionalKey(Schema.String)
})

export const CancelCommand = Schema.Struct({
  type: Schema.Literal("cancel"),
  id: Schema.String
})

export const Command = Schema.Union([StartCommand, CancelCommand])

// The TypeScript type comes from the schema, not the other way around.
export type Command = typeof Command.Type

// A wire format: a JSON string that holds a Command.
const CommandJson = Schema.fromJsonString(Command)

// Decoding untrusted input: parse JSON, then check the shape.
//      ┌─── (input: unknown) => Effect<Command, Schema.SchemaError>
//      ▼
export const decodeCommand = Schema.decodeUnknownEffect(CommandJson)

// Encoding the other way: Command -> JSON string.
export const encodeCommand = Schema.encodeEffect(CommandJson)

export const roundTrip = Effect.gen(function* () {
  const command = yield* decodeCommand(
    `{"type":"start","id":"s1","prompt":"hi"}`
  )
  if (command.type === "start") {
    yield* Effect.logInfo("start", command.prompt)
  }
  return yield* encodeCommand(command)
})

// Schemas can transform, not only check. On the wire this is a string;
// in code it is a DateTime.Utc.
export const Entry = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.DateTimeUtcFromString
})
export type Entry = typeof Entry.Type // { id: string; createdAt: DateTime.Utc }
export type EntryJson = typeof Entry.Encoded // { id: string; createdAt: string }
```

The TanStack analogue is a Zod schema passed to a form or a route loader. The
difference is the encode direction and the typed error channel.

**Vocabulary.** `Struct`, `Union([…])`, `Literal`, `Literals([…])`, `String`,
`Number`, `Int`, `Boolean`, `Array`, `optionalKey`, `Class` (a struct as a class
with methods), `TaggedError` (3.2), `fromJsonString`, `DateTimeUtcFromString`.
Decoders: `decodeUnknownEffect` for untrusted input inside Effect code,
`decodeUnknownSync` only at a non-Effect edge where a throw is acceptable.

**What to watch for in review**

- **Casts and hand-written guards** (`JSON.parse(line) as Command`) instead of
  decoding with the schema.
- **An interface declared separately from its schema.** The type should be
  derived with `typeof Schema.Type`, or the two can drift.
- **`decodeUnknownSync` inside Effect code.** It throws, which becomes a defect.
  Inside Effect code it should be `decodeUnknownEffect`.
- **Schema is where agents most often write Effect 3 code.** It changed the most
  between 3 and 4.

### 3.8 `Config`

**What it is.** Typed reads of configuration, by default from environment
variables. A `Config` can be `yield*`ed like an Effect.

**At runtime.** The value is read when the Effect that yields it runs, not at
import time. A missing or malformed value fails with a config error that names
the variable. Usually configs are read while building a layer, so a bad
environment fails at startup.

```ts
import { Config, Effect, Redacted } from "effect"

export const serverConfig = Effect.gen(function* () {
  const port = yield* Config.Port("PORT").pipe(Config.withDefault(4310))
  const dbPath = yield* Config.String("KUNKODO_DB_PATH")
  const token = yield* Config.Redacted("KUNKODO_TOKEN")
  const drainMs = yield* Config.Int("DRAIN_TIMEOUT_MS").pipe(
    Config.withDefault(60_000)
  )
  return { port, dbPath, token, drainMs }
})

// A Redacted value prints as <redacted>; unwrap it only where it is used.
export const authHeader = Effect.map(
  serverConfig,
  ({ token }) => `Bearer ${Redacted.value(token)}`
)
```

**What to watch for in review.** `process.env` read directly (untyped, and tests
can't override it). Secrets read with `Config.String` instead of
`Config.Redacted`, which keeps them out of logs.

### 3.9 Running a program at the edge

There are exactly two places Effects are turned into running work.

**A process entry point: `NodeRuntime.runMain`.** It runs one Effect as the main
fiber. On `SIGINT` or `SIGTERM` it interrupts that fiber, which closes every
scope and releases every layer in reverse order, then exits with a code that
reflects the result. It also reports an unhandled failure.

```ts
import { NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"

declare const SupervisorLive: Layer.Layer<never>

// A long-running service: a layer whose job is its side effects.
const Server = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Effect.logInfo("Agent Manager listening")
  })
)

// Layer.launch builds the layers and then waits forever. runMain runs it as
// the process's main fiber, and interrupts it on SIGINT/SIGTERM, which
// releases every layer in reverse order.
NodeRuntime.runMain(Layer.launch(Server.pipe(Layer.provide(SupervisorLive))))
```

**Non-Effect code calling into Effect: `ManagedRuntime`.** React components,
TanStack DB sync functions and framework handlers aren't Effects. A
`ManagedRuntime` is built once from the app's layer, then used to run Effects
from callbacks. It builds the layer on first use, shares it across runs, and
releases it on `dispose()`.

```ts
import { Context, Effect, Layer, ManagedRuntime, Stream } from "effect"

interface Entry {
  readonly cursor: number
  readonly text: string
}

class Feed extends Context.Service<
  Feed,
  {
    follow(afterCursor: number): Stream.Stream<Entry>
  }
>()("kunkodo/client/Feed") {}

declare const FeedLive: Layer.Layer<Feed>

// One runtime for the whole app, created at module load. It builds FeedLive
// on first use and keeps it until dispose().
export const runtime = ManagedRuntime.make(FeedLive)

// The bridge: plain callbacks in, a cleanup function out. This is the shape
// a TanStack DB sync function or a React effect expects.
export function subscribe(
  afterCursor: number,
  onEntry: (entry: Entry) => void
): () => void {
  const controller = new AbortController()
  const program = Effect.gen(function* () {
    const feed = yield* Feed
    yield* feed
      .follow(afterCursor)
      .pipe(Stream.runForEach((entry) => Effect.sync(() => onEntry(entry))))
  })
  // Aborting the signal interrupts the fiber, which closes the stream and
  // runs its finalizers.
  runtime.runPromise(program, { signal: controller.signal }).catch(() => {})
  return () => controller.abort()
}

// In React:
//   useEffect(() => subscribe(cursor, append), [cursor])
```

This is the shape of the TanStack DB adapter in decision 0022: Effect owns the
transport, and the seam is a function that takes callbacks and returns a
cleanup.

`runtime.runPromise` resolves with the value, or rejects with the typed error
itself (an instance of your `TaggedError` class). Use `runtime.runPromiseExit`
when the caller needs to tell failures from interruptions without a
`try`/`catch`.

**What to watch for in review**

- **`Effect.runPromise` in the middle of Effect code.** A second, separate run
  escapes the parent's interruption and services: interrupting the parent
  doesn't stop it, and its finalizers run only when it finishes on its own. The
  inner Effect should be `yield*`ed instead.
- **A new `ManagedRuntime` per component or request.** It rebuilds every layer
  each time; there should be one per app.
- **A runtime that is torn down without `dispose()`** (an Electron window, a
  test). Every resource in its layers leaks.

### 3.10 Testing with `@effect/vitest`

**What it is.** Vitest helpers that run each test as an Effect.

- `it.effect("name", () => Effect.gen(…))` runs the test on a fiber, with a
  scope that closes when the test ends and a `TestClock` that only moves when
  the test moves it (`TestClock.adjust`). `Effect.sleep` in code under test then
  completes instantly and deterministically.
- `it.live` is the same with the real clock.
- `layer(SomeLayer)("suite", (it) => { … })` builds a layer once for a block of
  tests and releases it afterwards.

**Why services make this work.** Code under test depends on interfaces (3.3). A
test provides a fake layer, usually `Layer.succeed(Service, {…})`, so tests need
no real processes, databases or network. Decision 0016 noted that this let the
spike's supervisor be tested without spawning Claude Code.

```ts
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema } from "effect"

class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  {
    sessionId: Schema.String
  }
) {}

class SessionStore extends Context.Service<
  SessionStore,
  {
    get(id: string): Effect.Effect<{ readonly id: string }, SessionNotFound>
  }
>()("kunkodo/SessionStore") {}

// The code under test only knows the SessionStore interface.
const describeSession = Effect.fn("describeSession")(function* (id: string) {
  const store = yield* SessionStore
  const session = yield* store.get(id)
  return `session ${session.id}`
})

// A fake: a plain object behind the same interface.
const FakeStore = Layer.succeed(
  SessionStore,
  SessionStore.of({
    get: (id) =>
      id === "s1"
        ? Effect.succeed({ id })
        : Effect.fail(new SessionNotFound({ sessionId: id }))
  })
)

describe("describeSession", () => {
  it.effect("describes a known session", () =>
    Effect.gen(function* () {
      const text = yield* describeSession("s1")
      assert.strictEqual(text, "session s1")
    }).pipe(Effect.provide(FakeStore))
  )

  it.effect("fails with SessionNotFound for an unknown id", () =>
    Effect.gen(function* () {
      // flip swaps the channels, so the error becomes the value to inspect.
      const error = yield* Effect.flip(describeSession("nope"))
      assert.instanceOf(error, SessionNotFound)
      assert.strictEqual(error.sessionId, "nope")
    }).pipe(Effect.provide(FakeStore))
  )
})
```

**What to watch for in review**

- **`Effect.runPromise` inside a plain `it(…)`.** It works, but loses the test
  clock and scope; `it.effect` is the form to expect.
- **Real `setTimeout` waits** in tests about timing. Forking the work and
  calling `TestClock.adjust` is faster and deterministic.
- **Whole `Exit` values compared with `deepStrictEqual`.** A failure raised
  inside `Effect.fn` carries a stack-trace annotation on its `Cause`, so it
  never deep-equals a hand-built `Exit.fail(…)`. `Effect.flip` (as above) is the
  reliable form.

## 4. Reading checklist for review

Go through this list when reviewing agent-written Effect code. Each item is
something that compiles and looks reasonable but breaks one of the guarantees
above. The idiom sections say why.

1. **Errors swallowed.** `Effect.ignore`, `Effect.catch(() => Effect.void)`,
   `catchCause` or `orDie` without a comment saying why that is safe. Ask which
   errors are being discarded and whether anyone should know.
2. **Work forked without an owner.** `Effect.forkDetach`, or `forkChild` inside
   a service method that returns before the work should end. Every fork should
   be joined, scoped, or held in a `FiberMap`/`FiberSet`.
3. **`run*` calls in the middle of Effect code.** `Effect.runPromise`, `runFork`
   or `runSync` anywhere except an entry point, a `ManagedRuntime` bridge, or a
   test. They escape interruption and services.
4. **Resources acquired without `acquireRelease`.** A spawn, open, listen or
   subscribe followed later by a separate cleanup line. Check that the release
   can't fail and can't hang.
5. **Promises wrapped wrongly.** `Effect.promise` for something that can reject;
   `tryPromise` that ignores the `signal` when the API accepts one (then
   interruption won't stop the underlying work).
6. **Throws and casts.** `throw`, `JSON.parse(…) as T`, hand-written type
   guards, or `decodeUnknownSync` inside Effect code.
7. **Layers provided in the middle of the program,** or module-level singletons
   where a service belongs.
8. **`catch` where `catchTag` was meant,** hiding error types added later.
9. **Streams collected that may not end** (`runCollect` on a live feed).
10. **Effect 3 APIs or patterns.** Anything in the left column of the
    [Effect 3 to 4 names table](../../.agents/rules/effect.md#effect-3-to-4-names).
    Most no longer compile; if one does, check it means what the author thought.
11. **APIs outside the idiom set** without a reason in the PR. Check them
    against `.reference/effect/` yourself; agents can invent plausible names.
12. **Unstable modules** (section 5) used outside the module that owns that
    domain, or depended on in ways that would break on a minor upgrade.

## 5. Domain modules

These are where Kunkodo's domain pieces live in Effect 4. They are pointers, not
tutorials: each has worked examples in `.reference/effect/ai-docs/` and full
docs in the source. **All of them are tagged `@stability unstable`**: they may
gain features in patch releases and break in minor releases. That is why
`effect` is pinned exactly and upgrades read the release notes. Modules in
packages other than `effect` (drivers, platform packages) are also unstable,
including `@effect/platform-node`.

| Domain          | Import from                                                       | Main modules                                                                                                                     | Decision |
| --------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------- |
| RPC             | `effect/rpc`                                                      | `Rpc`, `RpcGroup`, `RpcServer` (`layerProtocolWebsocket`), `RpcClient` (`layerProtocolSocket`), `RpcSerialization` (`layerJson`) | 0021     |
| WebSockets      | `effect/socket`                                                   | `Socket` (`makeWebSocket`, `layerWebSocket`)                                                                                     | 0021     |
| MCP server      | `effect/ai`                                                       | `McpServer` (`layerHttp`)                                                                                                        | 0021     |
| SQL             | `effect/sql`                                                      | `SqlClient`, `Migrator`, `SqlSchema`, `SqlModel`                                                                                 | 0020     |
| SQL drivers     | `@effect/sql-sqlite-node`, `@effect/sql-pg`, `@effect/sql-pglite` | `SqliteClient`, `PgClient`, `PgliteClient`                                                                                       | 0020     |
| Workflows       | `effect/workflow`                                                 | `Workflow`, `Activity`, `DurableDeferred`, `DurableClock`                                                                        | 0023     |
| Workflow engine | `effect/cluster`                                                  | `ClusterWorkflowEngine`, `SingleRunner`                                                                                          | 0023     |
| Reactivity      | `effect/reactivity`                                               | `Reactivity` (key-based invalidation, used by SQL); `Atom` (not used: 0022 chose TanStack DB)                                    | 0022     |
| Platform        | `@effect/platform-node`                                           | `NodeRuntime`, `NodeServices`, `NodeHttpServer`, `NodeSocket`                                                                    | 0025     |

Agents keep each of these behind a service in the package that owns its domain,
so an upgrade touches one place, and never query the workflow engine's internal
`cluster_*` tables. The full rules are in
[`.agents/rules/effect.md`](../../.agents/rules/effect.md#domain-modules).

## How this guide was verified

Every `ts` code block in this guide was extracted into its own file and
type-checked with `tsc --noEmit` (TypeScript 7.0.2) against the pinned `effect`
and `@effect/vitest` versions, with `strict`, `exactOptionalPropertyTypes`,
`noUncheckedIndexedAccess` and `verbatimModuleSyntax`. The type annotations in
comments were checked with type-level assertions. The test sample was run with
Vitest.

The runtime claims (sections 2 to 3.10: run-per-run, finalizer order and `Exit`,
interruption and `Fiber.interrupt` waiting, uninterruptible acquire and release,
fork ownership and start timing, `FiberMap` semantics, stream laziness and
iterator cleanup, `AbortSignal` bridging, layer sharing and release order,
`ManagedRuntime` lifetime, and the nested `runPromise` escape) were each checked
by a Node script run against the pinned version.

If a claim here turns out to be wrong for the pinned version, fix the guide in
the same PR as the code that found it.
