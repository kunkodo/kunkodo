import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { createServer, type Socket } from "node:net"
import { fakeAgentManager, type FakeAgentManagerState, fakePort } from "../test/FakeAgentManager.ts"
import { AgentManagerProbe, isRefused } from "./AgentManagerProbe.ts"
import { DesktopConfig, type LocalService } from "./DesktopConfig.ts"

const token = Redacted.make("a-token_of-the-characters-that-one-is-made-of")
const other = Redacted.make("another-token_that-this-data-directory-lacks")

const configAt = (port: number, service?: LocalService) =>
  Layer.effect(
    DesktopConfig,
    DesktopConfig.pipe(
      Effect.provide(DesktopConfig.layer(facts, service)),
      Effect.map(withPort(port))
    )
  )
const facts = { packaged: true, program: "main.js", bundledVersion: "1.0.0" }
const withPort = (port: number) => (config: DesktopConfig["Service"]) => ({
  ...config,
  port,
  url: `http://127.0.0.1:${port}`
})

/** The probe, against a fake Agent Manager in this process. */
const probing = (state: FakeAgentManagerState, service: LocalService = "agent-manager") =>
  Layer.unwrap(
    Effect.map(fakePort, (port) =>
      AgentManagerProbe.layer.pipe(Layer.provide(configAt(port, service)))
    )
  ).pipe(Layer.provideMerge(fakeAgentManager(state, service)))

const stateOf = (overrides: Partial<FakeAgentManagerState> = {}): FakeAgentManagerState => ({
  token,
  version: "1.0.0",
  ready: true,
  shutdowns: 0,
  ...overrides
})

/** A port that nothing listens on: one that the system gave out and took back. */
const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = createServer()
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        server.close(() => resolve(typeof address === "object" && address ? address.port : 0))
      })
    })
)

describe("AgentManagerProbe", () => {
  it.live("finds an Agent Manager that proves the token, and its version", () => {
    const state = stateOf({ version: "2.3.4" })
    return Effect.gen(function* () {
      const probe = yield* AgentManagerProbe
      assert.deepStrictEqual(yield* probe.check(token), { _tag: "Proven", version: "2.3.4" })
      assert.isTrue(yield* probe.answers)
    }).pipe(Effect.provide(probing(state)))
  })

  it.live(
    "proves the Coordinator token and uses its client endpoint for Health and Shutdown",
    () => {
      const state = stateOf({ version: "0.4.2" })
      return Effect.gen(function* () {
        const probe = yield* AgentManagerProbe
        assert.deepStrictEqual(yield* probe.check(other), { _tag: "Refused", step: "listener" })
        assert.deepStrictEqual(yield* probe.check(token), { _tag: "Proven", version: "0.4.2" })
        yield* probe.shutdown(token)
        assert.strictEqual(state.shutdowns, 1)
      }).pipe(Effect.provide(probing(state, "workstream-coordinator")))
    }
  )

  it.live("tells one that cannot prove the token from one that is still starting", () => {
    const state = stateOf({ token: other })
    return Effect.gen(function* () {
      const probe = yield* AgentManagerProbe
      assert.deepStrictEqual(yield* probe.check(token), { _tag: "Refused", step: "listener" })
      state.ready = false
      assert.deepStrictEqual(yield* probe.check(token), { _tag: "Refused", step: "starting" })
      // Another program's answer that is no challenge, which is not one starting.
      state.ready = "other"
      assert.deepStrictEqual(yield* probe.check(token), { _tag: "Refused", step: "challenge" })
      // Either way, something answers there.
      assert.isTrue(yield* probe.answers)
    }).pipe(Effect.provide(probing(state)))
  })

  it.live("asks the Agent Manager to stop", () => {
    const state = stateOf()
    return Effect.gen(function* () {
      const probe = yield* AgentManagerProbe
      yield* probe.shutdown(token)
      assert.strictEqual(state.shutdowns, 1)
    }).pipe(Effect.provide(probing(state)))
  })

  it.live("finds nothing where nothing listens", () =>
    Effect.gen(function* () {
      const port = yield* freePort
      const probe = yield* AgentManagerProbe.pipe(
        Effect.provide(AgentManagerProbe.layer.pipe(Layer.provide(configAt(port))))
      )
      assert.deepStrictEqual(yield* probe.check(token), { _tag: "Unreachable" })
      assert.isFalse(yield* probe.answers)
    })
  )

  it.effect("takes one that takes connections and answers none for one that is there", () =>
    Effect.gen(function* () {
      // It takes connections, and answers none of them.
      const connections = new Set<Socket>()
      const server = createServer((connection) => void connections.add(connection))
      const port = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) =>
            server.listen(0, "127.0.0.1", () => {
              const address = server.address()
              resolve(typeof address === "object" && address ? address.port : 0)
            })
          )
      )
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          server.close()
          for (const connection of connections) connection.destroy()
        })
      )
      const probe = yield* AgentManagerProbe.pipe(
        Effect.provide(AgentManagerProbe.layer.pipe(Layer.provide(configAt(port))))
      )
      /** Until the server has taken `count` connections, then past every timeout. */
      const waitingFor = <A>(count: number, effect: Effect.Effect<A>) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(effect, { startImmediately: true })
          while (connections.size < count) yield* Effect.promise(() => new Promise(setImmediate))
          yield* TestClock.adjust("11 seconds")
          return yield* Fiber.join(fiber)
        })
      // The challenge goes unanswered, as from nobody...
      assert.deepStrictEqual(yield* waitingFor(1, probe.check(token)), { _tag: "Unreachable" })
      // ...but something takes the connection: it is there.
      assert.isTrue(yield* waitingFor(2, probe.answers))
    })
  )

  it("tells a refused connection from other failures", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" })
    })
    assert.isTrue(isRefused({ reason: "Transport", cause: refused }))
    assert.isFalse(isRefused(new TypeError("fetch failed", { cause: new Error("socket hang up") })))
    assert.isFalse(isRefused(undefined))
  })
})
