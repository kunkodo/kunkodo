import { assert, describe, it } from "@effect/vitest"
import { NodeHttpServer } from "@effect/platform-node"
import {
  accessKey,
  challengeParameter,
  challengePath,
  MachineId,
  machineParameter,
  makeNonce,
  proveServer,
  rpcSubprotocol
} from "@kunkodo/protocol"
import { Cause, Effect, Fiber, Layer, Redacted, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import type * as NetAddress from "effect/net/NetAddress"
import { TestClock } from "effect/testing"
import { createServer } from "node:http"
import { proveAccess } from "./AccessProof.ts"
import { type Answer, fakeListener } from "./test/FakeListener.ts"

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

const url = "ws://127.0.0.1:7420/rpc"

class HostFailed extends Schema.TaggedError<HostFailed, { readonly brand: unique symbol }>()(
  "HostFailed",
  { detail: Schema.String }
) {}

/** Runs the exchange against a listener, with the token of the Agent Manager unless told otherwise. */
const against = (listener: ReturnType<typeof fakeListener>, token = listener.state.token) =>
  proveAccess("agent-manager", url, Redacted.make(token)).pipe(
    Effect.provide([listener.layer, CryptoLive])
  )

const unit = (character: string) => character.repeat(43)

const token = Redacted.make("a-token_of-the-characters-that-one-is-made-of")
/** What was asked of the server below. */
const requested: Array<string> = []

/**
 * A listener that sends the client on, to a place that answers as the Agent
 * Manager would for this address. A client that went there would take the
 * answer.
 */
const SendingOn = HttpRouter.serve(
  Layer.mergeAll(
    HttpRouter.add("GET", challengePath, (request) =>
      Effect.sync(() => {
        requested.push("the challenge")
        const { search } = new URL(request.url, "http://localhost")
        return HttpServerResponse.empty({
          status: 302,
          headers: { location: `/elsewhere${search}` }
        })
      })
    ),
    HttpRouter.add("GET", "/elsewhere", (request) =>
      Effect.gen(function* () {
        requested.push("elsewhere")
        const clientNonce =
          new URL(request.url, "http://localhost").searchParams.get(challengeParameter) ?? ""
        const authority = request.headers.host ?? ""
        const serverNonce = yield* makeNonce
        const key = yield* accessKey(token)
        const proof = yield* proveServer("agent-manager", key, {
          authority,
          clientNonce,
          serverNonce
        })
        return HttpServerResponse.jsonUnsafe({ nonce: serverNonce, proof })
      }).pipe(Effect.provide(CryptoLive), Effect.orDie)
    )
  ),
  { disableListenLog: true, disableLogger: true }
)

describe("proveAccess", () => {
  it.effect("proves the client to a listener that has proved the token, and sends no token", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const offered = yield* against(listener)
      assert.strictEqual(offered[0], rpcSubprotocol)
      assert.isTrue(yield* listener.admits(url, offered))

      // All that went out before the listener had proved itself: a random
      // number, in a request that a page may send to another origin as it is.
      assert.strictEqual(listener.asked.length, 1)
      const [asked] = listener.asked
      assert.match(
        asked?.url ?? "",
        /^http:\/\/127\.0\.0\.1:7420\/access\/challenge\?client=[A-Za-z0-9_-]{43}&service=agent-manager$/
      )
      assert.deepStrictEqual(asked?.headers, {})
      const sent = JSON.stringify([listener.asked, offered])
      assert.notInclude(sent, listener.state.token)
    })
  )

  it.effect("names the machine whose secret it proves, and sends no secret", () =>
    Effect.gen(function* () {
      const listener = fakeListener(undefined, "workstream-coordinator")
      const machineId = MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb267")
      const secret = Redacted.make(listener.state.token)
      const offered = yield* proveAccess(
        "workstream-coordinator",
        url,
        Effect.succeed({ machineId, secret })
      ).pipe(Effect.provide([listener.layer, CryptoLive]))
      assert.isTrue(yield* listener.admits(url, offered))
      const asked = new URL(listener.asked[0]?.url ?? "")
      assert.strictEqual(asked.searchParams.get(machineParameter), machineId)
      assert.notInclude(JSON.stringify([listener.asked, offered]), listener.state.token)
    })
  )

  it.effect("keeps the original Agent Manager exchange exclusive to Agent Manager clients", () =>
    Effect.gen(function* () {
      const listener = fakeListener(undefined, "legacy-agent-manager")
      const offered = yield* against(listener)
      assert.isTrue(yield* listener.admits(url, offered))

      const error = yield* proveAccess(
        "workstream-coordinator",
        url,
        Redacted.make(listener.state.token)
      ).pipe(Effect.provide([listener.layer, CryptoLive]), Effect.flip)
      assert.strictEqual(error.step, "listener")
    })
  )

  it.effect("asks with a new number each time, and proves over the listener's new one", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const first = yield* against(listener)
      const second = yield* against(listener)
      assert.notStrictEqual(listener.asked[0]?.clientNonce, listener.asked[1]?.clientNonce)
      assert.notStrictEqual(first[1], second[1])
      assert.isTrue(yield* listener.admits(url, second))
      assert.isTrue(yield* listener.admits(url, first))
    })
  )

  it.effect("goes no further with a listener that cannot prove the token", () =>
    Effect.gen(function* () {
      // What a program that took the Agent Manager's port can answer: a proof
      // under a token of its own, one it saw the Agent Manager give for another
      // number, the client's own number back, or anything at all.
      const [earlier] = yield* Effect.gen(function* () {
        const honest: Array<{ nonce: string; proof: string }> = []
        const listener = fakeListener((answer) => {
          honest.push(answer)
          return { body: answer }
        })
        yield* against(listener)
        return honest
      })
      assert.isDefined(earlier)
      const impostors: ReadonlyArray<Parameters<typeof fakeListener>[0]> = [
        () => ({ body: earlier }),
        ({ nonce }) => ({ body: { nonce, proof: unit("A") } }),
        ({ nonce }, { clientNonce }) => ({ body: { nonce, proof: clientNonce } }),
        ({ proof }) => ({ body: { nonce: unit("n"), proof } }),
        ({ nonce, proof }) => ({ body: { nonce: proof, proof: nonce } })
      ]
      for (const [index, answer] of impostors.entries()) {
        const listener = fakeListener(answer)
        const error = yield* against(listener).pipe(Effect.flip)
        assert.strictEqual(error._tag, "AccessUnproven", `impostor ${index}`)
        assert.strictEqual(error.step, "listener", `impostor ${index}`)
        // It was asked once, and told nothing else.
        assert.strictEqual(listener.asked.length, 1)
      }

      // Honest, but about another token: another user's Agent Manager.
      const other = fakeListener()
      const error = yield* against(other, "the-token-of-this-client_0123456789ABCDEFGH").pipe(
        Effect.flip
      )
      assert.strictEqual(error.step, "listener")
      assert.notInclude(`${error.message} ${JSON.stringify(error)}`, "the-token-of")
    })
  )

  it.effect("goes no further with a listener that does not answer as the Agent Manager does", () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<Answer> = [
        { status: 404, body: "Not found" },
        { status: 500, body: {} },
        { status: 401, body: { nonce: unit("n"), proof: unit("p") } },
        { body: "<!doctype html><title>Another program</title>" },
        { body: {} },
        { body: { nonce: unit("n") } },
        { body: { nonce: "short", proof: unit("p") } },
        { body: { nonce: unit("n"), proof: `${unit("p")}p` } },
        { body: [unit("n"), unit("p")] }
      ]
      for (const answer of answers) {
        const listener = fakeListener(() => answer)
        const error = yield* against(listener).pipe(Effect.flip)
        assert.strictEqual(error.step, "challenge", JSON.stringify(answer))
        assert.strictEqual(listener.asked.length, 1)
      }
    })
  )

  it.effect("reads no more of an answer than a challenge takes", () =>
    Effect.gen(function* () {
      // The right answer, with more behind it than anyone should have to
      // take in: it would do, if it were read to its end.
      const padded = fakeListener((honest) => ({
        body: `${JSON.stringify(honest)}${" ".repeat(100_000)}`
      }))
      assert.strictEqual((yield* against(padded).pipe(Effect.flip)).step, "challenge")
      const large = fakeListener(() => ({ body: "x".repeat(10_000_000) }))
      assert.strictEqual((yield* against(large).pipe(Effect.flip)).step, "challenge")

      // One that says how much it would send is not read at all.
      let started = false
      const announced = fakeListener(() => ({
        headers: { "content-length": "100000" },
        body: new ReadableStream({
          pull(controller) {
            started = true
            controller.enqueue(new Uint8Array(64))
          }
        })
      }))
      assert.strictEqual((yield* against(announced).pipe(Effect.flip)).step, "challenge")
      assert.isFalse(started)

      // One that never stops sending is cut off, and told so.
      let sent = 0
      let cancelled = false
      const endless = fakeListener(() => ({
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              sent += 64
              controller.enqueue(new Uint8Array(64).fill(32))
            },
            cancel() {
              cancelled = true
            }
          },
          { highWaterMark: 0 }
        )
      }))
      assert.strictEqual((yield* against(endless).pipe(Effect.flip)).step, "challenge")
      assert.isAtMost(sent, 1024)
      assert.isTrue(cancelled)
      // A challenge itself is well within what is read.
      assert.isBelow(JSON.stringify({ nonce: unit("n"), proof: unit("p") }).length, 256)
    })
  )

  it.live("takes the listener's own answer, and none that it is sent on to", () =>
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer
      const { port } = server.address as NetAddress.InetAddress
      const error = yield* proveAccess("agent-manager", `ws://127.0.0.1:${port}/rpc`, token).pipe(
        Effect.flip
      )
      assert.strictEqual(error.step, "challenge")
      assert.deepStrictEqual(requested, ["the challenge"])
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          FetchHttpClient.layer,
          CryptoLive,
          // Not the test server of the other tests: that brings a client of
          // its own, in place of the runtime's `fetch`.
          SendingOn.pipe(
            Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" }))
          )
        )
      )
    )
  )

  it.effect("marks a refused challenge connection as unreachable", () =>
    Effect.gen(function* () {
      const error = yield* proveAccess("agent-manager", url, token).pipe(
        Effect.provide([FetchHttpClient.layer, CryptoLive]),
        Effect.provideService(FetchHttpClient.Fetch, () =>
          Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))
        ),
        Effect.flip
      )
      assert.strictEqual(error.step, "challenge")
      assert.isTrue(error.unreachable)
    })
  )

  it.effect("gives up on a listener that takes too long, and can be given up on before", () =>
    Effect.gen(function* () {
      const listener = fakeListener(() => "never")
      const waiting = yield* against(listener).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("9 seconds")
      assert.isUndefined(waiting.pollUnsafe())
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* Fiber.join(waiting)).step, "challenge")

      const abandoned = yield* against(listener).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 second")
      // Returns: the wait for the listener does not hold it.
      yield* Fiber.interrupt(abandoned)
    })
  )

  it.effect("asks nothing of the listener without a token, and says nothing of why", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const failing = Effect.fail(new HostFailed({ detail: "SECRET of the host" }))
      const exit = yield* proveAccess("agent-manager", url, failing).pipe(
        Effect.provide([listener.layer, CryptoLive]),
        Effect.exit
      )
      assert(exit._tag === "Failure")
      const error = Cause.squash(exit.cause)
      assert(error instanceof Error && "step" in error)
      assert.strictEqual(error.step, "token")
      assert.notInclude(`${Cause.pretty(exit.cause)} ${JSON.stringify(exit.cause)}`, "SECRET")

      // What is no token at all.
      assert.strictEqual((yield* against(listener, "").pipe(Effect.flip)).step, "token")
      assert.deepStrictEqual(listener.asked, [])
    })
  )
})
