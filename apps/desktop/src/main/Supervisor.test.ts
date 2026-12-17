import { assert, describe, it } from "@effect/vitest"
import type { AgentManagerStatus } from "@kunkodo/ui"
import { Clock, ConfigProvider, Effect, Fiber, Layer, Redacted, References } from "effect"
import { TestClock } from "effect/testing"
import { machine, type Machine, onMachine } from "../test/FakeMachine.ts"
import { DesktopConfig } from "./DesktopConfig.ts"
import { pollInterval, startAttempts, Supervisor, waitLimit } from "./Supervisor.ts"

const supervising = (state: Machine) =>
  Supervisor.layer.pipe(
    Layer.provide(onMachine(state)),
    Layer.provideMerge(
      DesktopConfig.layer({ packaged: true, program: "main.js", bundledVersion: "1.0.0" })
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { KUNKODO_DATA_DIR: "/data", KUNKODO_AGENT_MANAGER_PORT: "17420" }
        })
      )
    ),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, "None"))
  )

/** Runs an effect to its end, moving the clock along as it waits. */
const settle = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect, { startImmediately: true })
    for (let waited = 0; fiber.pollUnsafe() === undefined; waited += pollInterval) {
      if (waited > 2 * waitLimit) return yield* Effect.die("It never ended.")
      yield* TestClock.adjust(pollInterval)
    }
    return yield* Fiber.join(fiber)
  })

/** The statuses that the supervisor went through. */
const watch = Effect.gen(function* () {
  const { status } = yield* Supervisor
  const seen: Array<AgentManagerStatus> = []
  status.subscribe(() => seen.push(status.getSnapshot()))
  return seen
})

const states = (seen: ReadonlyArray<AgentManagerStatus>) => seen.map(({ state }) => state)

const tokenOf = Effect.gen(function* () {
  const supervisor = yield* Supervisor
  return Redacted.value(yield* settle(supervisor.token))
})

const problemOf = Effect.gen(function* () {
  const supervisor = yield* Supervisor
  return (yield* settle(Effect.flip(supervisor.token))).problem
})

describe("Supervisor", () => {
  it.effect(
    "uses an Agent Manager of its version that proves the token, and starts nothing",
    () => {
      const state = machine({ running: { version: "1.0.0", token: "token-1", ready: true } })
      return Effect.gen(function* () {
        assert.strictEqual(yield* tokenOf, "token-1")
        assert.deepStrictEqual(state.events, ["check: Proven"])
        const { status } = yield* Supervisor
        assert.deepStrictEqual(status.getSnapshot(), { state: "running", version: "1.0.0" })
      }).pipe(Effect.provide(supervising(state)))
    }
  )

  it.effect("keeps a newer Agent Manager: a newer one never breaks an older client", () => {
    const state = machine({ running: { version: "1.1.0", token: "token-1", ready: true } })
    return Effect.gen(function* () {
      assert.strictEqual(yield* tokenOf, "token-1")
      assert.deepStrictEqual(state.events, ["check: Proven"])
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("starts its own when nothing answers, and waits until it proves the token", () => {
    // Each look reads the token, then checks the port: two looks a time.
    const state = machine({ start: { comes: "up", version: "1.0.0", after: 4 } })
    return Effect.gen(function* () {
      const seen = yield* watch
      assert.strictEqual(yield* tokenOf, "token-1")
      assert.deepStrictEqual(state.events, [
        "check: Unreachable",
        "start",
        "check: Unreachable",
        "check: Unreachable",
        "check: Proven"
      ])
      assert.deepStrictEqual(states(seen), ["checking", "starting", "running"])
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("replaces an older Agent Manager: asks it to stop, waits, then starts its own", () => {
    const state = machine({ running: { version: "0.9.0", token: "token-1", ready: true } })
    return Effect.gen(function* () {
      const seen = yield* watch
      assert.strictEqual(yield* tokenOf, "token-1")
      assert.deepStrictEqual(state.events, ["check: Proven", "shutdown", "start", "check: Proven"])
      assert.deepStrictEqual(state.running, { version: "1.0.0", token: "token-1", ready: true })
      assert.deepStrictEqual(seen.slice(0, 3), [
        { state: "checking" },
        { state: "restarting", from: "0.9.0" },
        { state: "starting" }
      ])
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("starts nothing while an older Agent Manager that will not stop holds the port", () => {
    const state = machine({
      running: { version: "0.9.0", token: "token-1", ready: true },
      obeys: false
    })
    return Effect.gen(function* () {
      assert.match(yield* problemOf, /version 0\.9\.0\) did not stop/)
      assert.notInclude(state.events, "start")
    }).pipe(Effect.provide(supervising(state)))
  })

  for (const problem of ["missing", "malformed", "exposed"] as const)
    it.effect(
      `starts one when the token is ${problem} and nothing answers: it makes a new token`,
      () => {
        const state = machine({ file: { problem } })
        return Effect.gen(function* () {
          assert.strictEqual(yield* tokenOf, "token-new")
          assert.deepStrictEqual(state.events, ["start", "check: Proven"])
        }).pipe(Effect.provide(supervising(state)))
      }
    )

  it.effect("says what to do when the token is unusable and something answers", () => {
    const state = machine({
      file: { problem: "exposed" },
      running: { version: "1.0.0", token: "token-1", ready: true }
    })
    return Effect.gen(function* () {
      const problem = yield* problemOf
      assert.include(problem, "client token at /data/agent-manager/client-token is exposed")
      assert.deepStrictEqual(state.events, [])
      const { status } = yield* Supervisor
      assert.deepStrictEqual(status.getSnapshot(), { state: "failed", problem })
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect(
    "starts nothing for a data directory that is not its own, or a token it cannot read",
    () =>
      Effect.gen(function* () {
        for (const file of ["not ours", { problem: "unreadable" }] as const) {
          const state = machine({ file })
          const problem = yield* problemOf.pipe(Effect.provide(supervising(state)))
          assert.match(problem, file === "not ours" ? /is a link/ : /cannot be read/)
          assert.deepStrictEqual(state.events, [])
        }
      })
  )

  it.effect("starts nothing, and waits for nothing, when another program holds the port", () =>
    Effect.gen(function* () {
      for (const other of [true, "http"] as const) {
        const state = machine({ other })
        const problem = yield* problemOf.pipe(Effect.provide(supervising(state)))
        assert.include(problem, "did not prove the client token of /data/agent-manager")
        assert.deepStrictEqual(state.events, ["check: Refused"])
      }
    })
  )

  it.effect("waits for an Agent Manager that is still starting", () => {
    const state = machine({ running: { version: "1.0.0", token: "token-1", ready: false } })
    return Effect.gen(function* () {
      const supervisor = yield* Supervisor
      const fiber = yield* Effect.forkChild(supervisor.token, { startImmediately: true })
      yield* TestClock.adjust(pollInterval * 3)
      assert.isUndefined(fiber.pollUnsafe())
      state.running = { version: "1.0.0", token: "token-1", ready: true }
      yield* TestClock.adjust(pollInterval)
      assert.strictEqual(Redacted.value(yield* Fiber.join(fiber)), "token-1")
      assert.notInclude(state.events, "start")
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("gives up on one that never answers, or exits, and says where its log is", () =>
    Effect.gen(function* () {
      for (const start of [{ comes: "never" }, { comes: "exits" }] as const) {
        const state = machine({ start })
        const problem = yield* problemOf.pipe(Effect.provide(supervising(state)))
        assert.include(problem, "/data/agent-manager/agent-manager.log")
        assert.match(
          problem,
          start.comes === "never" ? /within 30 seconds/ : /stopped as it started/
        )
      }
      const failing = machine({ start: { comes: "fails" } })
      assert.include(
        yield* problemOf.pipe(Effect.provide(supervising(failing))),
        "could not be started"
      )
    })
  )

  it.effect("gives up after the time that passed, whatever the wall clock says", () =>
    Effect.gen(function* () {
      // A wall clock set back as fast as time passes: it stands still.
      const clock = yield* Clock.Clock
      const stopped: Clock.Clock = {
        ...clock,
        currentTimeMillisUnsafe: () => 0,
        currentTimeMillis: Effect.succeed(0),
        currentTimeNanosUnsafe: () => 0n,
        currentTimeNanos: Effect.succeed(0n)
      }
      const problem = yield* problemOf.pipe(
        Effect.provide(supervising(machine({ start: { comes: "never" } }))),
        Effect.provideService(Clock.Clock, stopped)
      )
      assert.match(problem, /within 30 seconds/)
    })
  )

  it.effect("stops the Agent Manager, and starts none until asked again", () => {
    const state = machine({ running: { version: "1.0.0", token: "token-1", ready: true } })
    return Effect.gen(function* () {
      const supervisor = yield* Supervisor
      yield* settle(supervisor.stop)
      assert.isUndefined(state.running)
      assert.deepStrictEqual(supervisor.status.getSnapshot(), { state: "stopped" })
      assert.match(yield* problemOf, /stopped\. Choose Start Agent Manager/)
      // The page asking for the token changes nothing of that.
      assert.deepStrictEqual(supervisor.status.getSnapshot(), { state: "stopped" })
      assert.notInclude(state.events, "start")

      yield* settle(supervisor.start)
      assert.deepStrictEqual(supervisor.status.getSnapshot(), {
        state: "running",
        version: "1.0.0"
      })
      assert.strictEqual(yield* tokenOf, "token-1")
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("does one thing at a time: a token asked for during a start waits for it", () => {
    const state = machine({ start: { comes: "up", version: "1.0.0", after: 2 } })
    return Effect.gen(function* () {
      const supervisor = yield* Supervisor
      const tokens = yield* settle(
        Effect.all([supervisor.token, supervisor.token], { concurrency: 2 })
      )
      assert.deepStrictEqual(tokens.map(Redacted.value), ["token-1", "token-1"])
      assert.strictEqual(state.events.filter((event) => event === "start").length, 1)
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect(
    "checks the version of one that answers only after it is ready, and replaces an older one",
    () => {
      const state = machine({ running: { version: "0.9.0", token: "token-1", ready: false } })
      return Effect.gen(function* () {
        const supervisor = yield* Supervisor
        const fiber = yield* Effect.forkChild(supervisor.token, { startImmediately: true })
        yield* TestClock.adjust(pollInterval * 2)
        state.running = { version: "0.9.0", token: "token-1", ready: true }
        const token = yield* settle(Fiber.join(fiber))
        assert.strictEqual(Redacted.value(token), "token-1")
        assert.include(state.events, "shutdown")
        assert.deepStrictEqual(state.running, { version: "1.0.0", token: "token-1", ready: true })
      }).pipe(Effect.provide(supervising(state)))
    }
  )

  it.effect("gives no token for an older one that answers in place of the one it started", () => {
    const state = machine({ start: { comes: "up", version: "0.9.0" } })
    return Effect.gen(function* () {
      assert.include(
        yield* problemOf,
        "version 0.9.0 answers at 127.0.0.1:17420 in place of this app's"
      )
      assert.notInclude(state.events, "shutdown")
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("starts it again while the one before it still holds the data directory", () => {
    const state = machine({
      running: { version: "0.9.0", token: "token-1", ready: true },
      start: { comes: "locked", times: 2, version: "1.0.0" }
    })
    return Effect.gen(function* () {
      assert.strictEqual(yield* tokenOf, "token-1")
      assert.strictEqual(state.events.filter((event) => event === "start").length, 3)
      assert.deepStrictEqual(state.running, { version: "1.0.0", token: "token-1", ready: true })
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("gives up on one that keeps exiting as it starts", () => {
    const state = machine({ start: { comes: "locked", times: 99, version: "1.0.0" } })
    return Effect.gen(function* () {
      assert.include(yield* problemOf, `stopped as it started, ${startAttempts} times`)
      assert.strictEqual(state.events.filter((event) => event === "start").length, startAttempts)
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect("clears the stop in the same turn as it starts: Stop then Start ends started", () => {
    const state = machine({ running: { version: "1.0.0", token: "token-1", ready: false } })
    return Effect.gen(function* () {
      const supervisor = yield* Supervisor
      // A token request holds the permit, waiting for one that is starting,
      // while Stop and then Start queue up behind it.
      const token = yield* Effect.forkChild(Effect.ignore(supervisor.token), {
        startImmediately: true
      })
      yield* TestClock.adjust(pollInterval)
      const stop = yield* Effect.forkChild(supervisor.stop, { startImmediately: true })
      const start = yield* Effect.forkChild(supervisor.start, { startImmediately: true })
      state.running = { version: "1.0.0", token: "token-1", ready: true }
      yield* settle(Fiber.join(token))
      yield* settle(Fiber.join(stop))
      yield* settle(Fiber.join(start))
      assert.deepStrictEqual(supervisor.status.getSnapshot(), {
        state: "running",
        version: "1.0.0"
      })
      assert.deepStrictEqual(state.events.slice(-4), [
        "shutdown",
        "check: Unreachable",
        "start",
        "check: Proven"
      ])
    }).pipe(Effect.provide(supervising(state)))
  })

  it.effect(
    "starts none beside something that takes connections and answers none, and says so",
    () => {
      const state = machine({ silent: true })
      return Effect.gen(function* () {
        assert.include(yield* problemOf, "takes connections at 127.0.0.1:17420 but does not answer")
        assert.notInclude(state.events, "start")
      }).pipe(Effect.provide(supervising(state)))
    }
  )

  it.effect("uses one that was too slow to answer once it answers", () => {
    const state = machine({ silent: true })
    return Effect.gen(function* () {
      const supervisor = yield* Supervisor
      const fiber = yield* Effect.forkChild(supervisor.token, { startImmediately: true })
      yield* TestClock.adjust(pollInterval * 3)
      state.silent = false
      state.running = { version: "1.0.0", token: "token-1", ready: true }
      assert.strictEqual(Redacted.value(yield* settle(Fiber.join(fiber))), "token-1")
      assert.notInclude(state.events, "start")
    }).pipe(Effect.provide(supervising(state)))
  })
})
