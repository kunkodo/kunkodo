import { PgClient } from "@effect/sql-pg"
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Exit, Fiber, Layer, Redacted, Scope } from "effect"
import { SingleProcess } from "./SingleProcess.ts"
import { makePostgresDatabase, testPostgresUrl } from "./test/Dialects.ts"
import { endLockHolder, locks, locksBecome } from "./test/PostgresLocks.ts"

/** A process of the Coordinator at `url`, as far as its lock: closing the scope stops it. */
const startOn = Effect.fnUntraced(function* (url: Redacted.Redacted<string>) {
  const scope = yield* Effect.acquireRelease(Scope.make(), (made) => Scope.close(made, Exit.void))
  const started = yield* Layer.buildWithScope(SingleProcess.layerPostgres(url), scope).pipe(
    Effect.map((context) => Context.get(context, SingleProcess)),
    Effect.forkChild({ startImmediately: true })
  )
  return { started, stop: Scope.close(scope, Exit.void) }
})

// With a real Postgres, and so real time.
describe.skipIf(testPostgresUrl === undefined)("one process per Postgres database", () => {
  it.live("makes the next process wait for the last to stop, whatever timeouts are set", () =>
    Effect.gen(function* () {
      const database = yield* makePostgresDatabase
      const url = new URL(Redacted.value(database))
      url.searchParams.set(
        "options",
        "-c statement_timeout=50 -c lock_timeout=50 -c idle_session_timeout=50"
      )
      yield* Effect.gen(function* () {
        const first = yield* startOn(Redacted.make(url.href))
        yield* Fiber.join(first.started)
        const second = yield* startOn(Redacted.make(url.href))
        yield* locksBecome(true, false)
        // Longer than each timeout, for the one that holds and the one that waits.
        yield* Effect.sleep("300 millis")
        assert.deepStrictEqual(yield* locks, [true, false])
        assert.isUndefined(second.started.pollUnsafe())
        yield* first.stop
        yield* Fiber.join(second.started)
        yield* locksBecome(true)
      }).pipe(Effect.provide(PgClient.layer({ url: database })))
    })
  )

  it.live("stops waiting when it is asked to stop", () =>
    Effect.gen(function* () {
      const url = yield* makePostgresDatabase
      yield* Effect.gen(function* () {
        const first = yield* startOn(url)
        yield* Fiber.join(first.started)
        const second = yield* startOn(url)
        yield* locksBecome(true, false)
        yield* Fiber.interrupt(second.started)
        yield* locksBecome(true)
      }).pipe(Effect.provide(PgClient.layer({ url })))
    })
  )

  it.live("does not wait for a process on another database", () =>
    Effect.gen(function* () {
      const first = yield* startOn(yield* makePostgresDatabase)
      yield* Fiber.join(first.started)
      const second = yield* startOn(yield* makePostgresDatabase)
      yield* Fiber.join(second.started)
    })
  )

  it.live("says when its lock is lost, which another process then takes", () =>
    Effect.gen(function* () {
      const url = yield* makePostgresDatabase
      yield* Effect.gen(function* () {
        const first = yield* startOn(url)
        const { lost } = yield* Fiber.join(first.started)
        const losing = yield* Effect.forkChild(Effect.flip(lost), { startImmediately: true })
        yield* Effect.sleep("100 millis")
        assert.isUndefined(losing.pollUnsafe())
        yield* endLockHolder
        assert.strictEqual((yield* Fiber.join(losing))._tag, "DatabaseLockLost")
        const second = yield* startOn(url)
        yield* Fiber.join(second.started)
      }).pipe(Effect.provide(PgClient.layer({ url })))
    })
  )
})
