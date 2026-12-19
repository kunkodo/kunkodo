import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Fiber, Layer } from "effect"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"
import { fakeWebSockets } from "./test/FakeWebSockets.ts"
import {
  cannotOpen,
  layerWebSocketProtocolNoDeps,
  makeWebSocket,
  type Subprotocols
} from "./WebSocketProtocol.ts"

const url = "ws://agent-manager.test/rpc"

/** Lets the other fibers run until something holds. */
const until = Effect.fnUntraced(function* (holds: () => boolean) {
  while (!holds()) yield* Effect.yieldNow
})

describe("layerWebSocketProtocol", () => {
  it.effect("offers no subprotocol unless it is given some", () =>
    Effect.gen(function* () {
      const webSockets = fakeWebSockets()
      yield* Layer.build(layerWebSocketProtocolNoDeps(url).pipe(Layer.provide(webSockets.layer)))
      const first = yield* webSockets.dial(0)
      assert.strictEqual(first.url, url)
      assert.isUndefined(first.offered)
    })
  )

  it.effect("asks for its subprotocols again for the connection after one that was refused", () =>
    Effect.gen(function* () {
      const webSockets = fakeWebSockets()
      let asked = 0
      const subprotocols = Effect.sync(() => ["rpc", `proof.${++asked}`])
      yield* Layer.build(
        layerWebSocketProtocolNoDeps(url, subprotocols).pipe(Layer.provide(webSockets.layer))
      )
      const first = yield* webSockets.dial(0)
      assert.deepStrictEqual(first.offered, ["rpc", "proof.1"])
      assert.deepStrictEqual(first.closed, [])

      first.refuse()
      // Not at once: it backs off, as from a server that is not there.
      yield* TestClock.adjust("400 millis")
      assert.strictEqual(webSockets.dialled.length, 1)
      yield* TestClock.adjust("100 millis")
      const second = yield* webSockets.dial(1)
      assert.deepStrictEqual(second.offered, ["rpc", "proof.2"])
      // It let go of the one that was refused, and holds on to the next.
      assert.deepStrictEqual(first.closed, [1000])
      assert.deepStrictEqual(second.closed, [])
    })
  )

  it.effect("closes its WebSocket when the client is done with it", () =>
    Effect.gen(function* () {
      const webSockets = fakeWebSockets()
      const first = yield* Effect.gen(function* () {
        yield* Layer.build(layerWebSocketProtocolNoDeps(url).pipe(Layer.provide(webSockets.layer)))
        return yield* webSockets.dial(0)
      }).pipe(Effect.scoped)
      assert.deepStrictEqual(first.closed, [1000])
    })
  )

  it.effect("tries again later when its subprotocols cannot be had yet", () =>
    Effect.gen(function* () {
      const webSockets = fakeWebSockets()
      let asked = 0
      const subprotocols = Effect.suspend(() =>
        ++asked === 1 ? Effect.fail(cannotOpen("not yet")) : Effect.succeed(["rpc", "proof"])
      )
      yield* Layer.build(
        layerWebSocketProtocolNoDeps(url, subprotocols).pipe(Layer.provide(webSockets.layer))
      )
      yield* TestClock.adjust("400 millis")
      assert.deepStrictEqual(webSockets.dialled, [])
      yield* TestClock.adjust("100 millis")
      const first = yield* webSockets.dial(0)
      assert.deepStrictEqual(first.offered, ["rpc", "proof"])
      assert.strictEqual(asked, 2)
    })
  )

  it.effect("lets go of a connection whose subprotocols are still being asked for", () =>
    Effect.gen(function* () {
      const webSockets = fakeWebSockets()
      let asking = 0
      // As a host that does not answer, or a listener that takes its time.
      const subprotocols = Effect.suspend(() => {
        asking++
        return Effect.never
      })
      yield* Effect.gen(function* () {
        yield* Layer.build(
          layerWebSocketProtocolNoDeps(url, subprotocols).pipe(Layer.provide(webSockets.layer))
        )
        yield* until(() => asking > 0)
        // Here the client is closed. That returns, and leaves no WebSocket.
      }).pipe(Effect.scoped)
      assert.strictEqual(asking, 1)
      assert.deepStrictEqual(webSockets.dialled, [])
    })
  )
})

describe("makeWebSocket", () => {
  it.effect("makes no WebSocket for a reader that was given up while it asked", () =>
    Effect.gen(function* () {
      const webSockets = fakeWebSockets()
      let asking = 0
      let finished = false
      const subprotocols: Subprotocols = Effect.suspend(() => {
        asking++
        return Effect.onInterrupt(Effect.never, () =>
          Effect.sync(() => {
            finished = true
          })
        )
      })
      const socket = yield* makeWebSocket(url, subprotocols).pipe(Effect.provide(webSockets.layer))
      const reading = yield* socket.reader.pipe(Effect.scoped, Effect.forkChild)
      yield* until(() => asking > 0)
      yield* Fiber.interrupt(reading)
      assert.isTrue(finished)
      assert.deepStrictEqual(webSockets.dialled, [])
    })
  )

  it.effect("says nothing of the subprotocols when the runtime will not make the WebSocket", () =>
    Effect.gen(function* () {
      // As Chromium and Node refuse a subprotocol that is not a token.
      const webSockets = fakeWebSockets(
        (_, offered) => new SyntaxError(`The subprotocol '${String(offered)}' is invalid.`)
      )
      const socket = yield* makeWebSocket(url, Effect.succeed(["proof.SECRET with a space"])).pipe(
        Effect.provide(webSockets.layer)
      )
      const exit = yield* socket.reader.pipe(Effect.scoped, Effect.exit)
      assert(exit._tag === "Failure")
      const error = yield* socket.reader.pipe(Effect.scoped, Effect.flip)
      assert(Socket.isSocketError(error))
      assert.strictEqual(error.reason._tag, "SocketOpenError")
      assert.notInclude(`${Cause.pretty(exit.cause)} ${JSON.stringify(error)}`, "SECRET")
    })
  )
})
