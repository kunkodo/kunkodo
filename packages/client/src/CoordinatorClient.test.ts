import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { type Connection } from "./AgentManagerClient.ts"
import { CoordinatorClient, coordinatorRpcUrl } from "./CoordinatorClient.ts"
import { RetryNow } from "./RetryNow.ts"
import { fakeListener } from "./test/FakeListener.ts"
import { until } from "./test/FakeManager.ts"
import { fakeWebSockets } from "./test/FakeWebSockets.ts"

describe("CoordinatorClient", () => {
  it.effect("proves the Coordinator label and rereads a rotated token on Retry now", () =>
    Effect.gen(function* () {
      const listener = fakeListener(undefined, "workstream-coordinator")
      const sockets = fakeWebSockets()
      const states: Connection[] = []
      const retryNow = new RetryNow()
      let reads = 0
      const url = coordinatorRpcUrl("http://127.0.0.1:7430")
      yield* Layer.build(
        CoordinatorClient.layerNoDeps({
          url,
          token: Effect.sync(() => {
            reads++
            return Redacted.make(listener.state.token)
          }),
          retryNow,
          onConnection: (state) => states.push(state)
        }).pipe(Layer.provide([listener.layer, sockets.layer]))
      )
      const first = yield* sockets.dial(0)
      assert.strictEqual(first.url, "ws://127.0.0.1:7430/rpc/client")
      assert.isTrue(yield* listener.admits(first.url, first.offered))
      first.open()
      yield* until(() => states.at(-1)?.status === "live")
      first.refuse()
      yield* until(() => states.at(-1)?.status === "retrying")
      listener.state.token = "a-fresh-coordinator-token_9876543210"
      retryNow.now()
      const second = yield* sockets.dial(1)
      assert.isTrue(yield* listener.admits(second.url, second.offered))
      assert.strictEqual(reads, 2)
      assert.notDeepEqual(first.offered, second.offered)
    })
  )

  it.effect("refuses the Agent Manager's proof even when given the same token", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const sockets = fakeWebSockets()
      const states: Connection[] = []
      yield* Layer.build(
        CoordinatorClient.layerNoDeps({
          url: coordinatorRpcUrl("http://127.0.0.1:7430"),
          token: Redacted.make(listener.state.token),
          onConnection: (state) => states.push(state)
        }).pipe(Layer.provide([listener.layer, sockets.layer]))
      )
      yield* until(() => states.length > 0)
      assert.deepEqual(states, [{ status: "unproven", step: "listener" }])
      assert.lengthOf(sockets.dialled, 0)
    })
  )
})
