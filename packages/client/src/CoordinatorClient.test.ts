import { MachineId, machineRefusedHeader } from "@kunkodo/protocol"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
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

  it.effect("stops retrying a refused machine challenge", () =>
    Effect.gen(function* () {
      let revoked = false
      const listener = fakeListener(
        (honest) =>
          revoked
            ? { status: 401, headers: { [machineRefusedHeader]: "1" }, body: "Refused" }
            : { body: honest },
        "workstream-coordinator"
      )
      const sockets = fakeWebSockets()
      const states: Connection[] = []
      const retryNow = new RetryNow()
      yield* Layer.build(
        CoordinatorClient.layerNoDeps({
          url: coordinatorRpcUrl("https://team.example"),
          token: {
            machineId: MachineId.make("01960000-1111-7111-8111-111111111166"),
            secret: Redacted.make(listener.state.token)
          },
          retryNow,
          onConnection: (state) => states.push(state)
        }).pipe(Layer.provide([listener.layer, sockets.layer]))
      )
      const socket = yield* sockets.dial(0)
      socket.open()
      yield* until(() => states.at(-1)?.status === "live")
      revoked = true
      socket.refuse()
      yield* until(() => states.at(-1)?.status === "retrying")
      retryNow.now()
      yield* until(() => states.at(-1)?.status === "revoked")
      yield* TestClock.adjust("1 minute")
      assert.lengthOf(listener.asked, 2)
      assert.lengthOf(sockets.dialled, 1)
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
