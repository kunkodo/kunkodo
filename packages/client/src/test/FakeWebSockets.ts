// Test support: WebSockets that go nowhere, and say what was asked of them.
// Only the tests import this.
import { Effect, Layer } from "effect"
import { Socket } from "effect/socket"

type Listener = (event: Socket.WebSocketEvent) => void

/** One connection that a client tried to open. */
export class FakeWebSocket implements Socket.WebSocketLike {
  readyState = 0
  readonly url: string
  /** The subprotocols that it offered. */
  readonly offered: ReadonlyArray<string> | undefined
  /** The code of each time the client closed it. */
  readonly closed: Array<number | undefined> = []
  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(url: string, offered: ReadonlyArray<string> | undefined) {
    this.url = url
    this.offered = offered
  }

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set()
    this.listeners.set(type, listeners.add(listener))
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener)
  }
  close(code?: number) {
    this.closed.push(code)
  }
  send() {}

  private fire(type: string, event: Socket.WebSocketEvent = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener({ type, ...event })
  }
  open() {
    this.readyState = 1
    this.fire("open")
  }
  /** As a runtime reports a server that refused the handshake, or is not there. */
  refuse() {
    this.fire("error")
    this.fire("close", { code: 1006 })
  }
}

/** A way of making WebSockets that only records them, or fails as `refuses` says. */
export const fakeWebSockets = (refuses?: (url: string, offered: unknown) => Error | undefined) => {
  const dialled: Array<FakeWebSocket> = []
  const layer = Layer.succeed(Socket.WebSocketConstructor, (url, offered) => {
    const refusal = refuses?.(url, offered)
    if (refusal !== undefined) throw refusal
    const webSocket = new FakeWebSocket(
      url,
      typeof offered === "string" ? [offered] : Array.isArray(offered) ? offered : undefined
    )
    dialled.push(webSocket)
    return webSocket
  })
  /** The connection that is tried as the nth, from 0, once the client has got to it. */
  const dial = Effect.fnUntraced(function* (index: number) {
    while (dialled.length <= index) yield* Effect.yieldNow
    const webSocket = dialled[index]
    if (webSocket === undefined) return yield* Effect.die("No connection was tried")
    return webSocket
  })
  return { layer, dialled, dial }
}
