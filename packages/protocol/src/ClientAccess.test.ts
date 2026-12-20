import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Redacted, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { createHmac } from "node:crypto"
import {
  AccessChallenge,
  accessKey,
  authorityOf,
  challengeUrl,
  makeNonce,
  presentedProof,
  proveClient,
  proveServer,
  rpcSubprotocol,
  subprotocolsWith,
  verifyClient,
  verifyServer
} from "./ClientAccess.ts"

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

const token = "a-token_of-the-characters-that-one-is-made-of"
const authority = "127.0.0.1:7420"
const unit = (character: string) => character.repeat(43)
const [clientNonce, serverNonce] = [unit("c"), unit("s")]
const keyOf = (secret: string) => accessKey(Redacted.make(secret))

/** The same proof, worked out without any of the code under test. */
const hmac = (secret: string, ...parts: ReadonlyArray<string>) =>
  createHmac("sha256", secret).update(parts.join("\n")).digest("base64url")

describe("the proofs that a client and the Agent Manager give each other", () => {
  it.effect("are HMAC-SHA256 under the token, over a label, the address and the nonces", () =>
    Effect.gen(function* () {
      const key = yield* keyOf(token)
      const exchange = { authority, clientNonce, serverNonce }
      assert.strictEqual(
        yield* proveServer("agent-manager", key, exchange),
        hmac(token, "kunkodo-server:agent-manager", authority, clientNonce, serverNonce)
      )
      assert.strictEqual(
        yield* proveClient("agent-manager", key, exchange),
        hmac(token, "kunkodo-client:agent-manager", authority, serverNonce)
      )
    }).pipe(Effect.provide(CryptoLive))
  )

  it.effect("binds both proof directions to their service even with identical tokens", () =>
    Effect.gen(function* () {
      const key = yield* keyOf(token)
      const exchange = { authority, clientNonce, serverNonce }
      const services = ["agent-manager", "workstream-coordinator", "legacy-agent-manager"] as const
      for (const service of services) {
        const server = yield* proveServer(service, key, exchange)
        const client = yield* proveClient(service, key, exchange)
        for (const expected of services) {
          assert.strictEqual(
            yield* verifyServer(expected, key, exchange, server),
            service === expected
          )
          assert.strictEqual(
            yield* verifyClient(expected, key, exchange, client),
            service === expected
          )
        }
      }
      assert.strictEqual(
        yield* proveServer("legacy-agent-manager", key, exchange),
        hmac(token, "kunkodo-server", authority, clientNonce, serverNonce)
      )
      assert.strictEqual(
        yield* proveClient("legacy-agent-manager", key, exchange),
        hmac(token, "kunkodo-client", authority, serverNonce)
      )
    }).pipe(Effect.provide(CryptoLive))
  )

  it.effect("verify for the exchange they were made for, and for no other", () =>
    Effect.gen(function* () {
      const key = yield* keyOf(token)
      const exchange = { authority, clientNonce, serverNonce }
      const server = yield* proveServer("agent-manager", key, exchange)
      const client = yield* proveClient("agent-manager", key, exchange)
      assert.isTrue(yield* verifyServer("agent-manager", key, exchange, server))
      assert.isTrue(yield* verifyClient("agent-manager", key, exchange, client))

      const others = [
        // Another port, as a program that passes the exchange on listens on.
        { ...exchange, authority: "127.0.0.1:7421" },
        { ...exchange, authority: "localhost:7420" },
        { ...exchange, serverNonce: unit("x") },
        { ...exchange, clientNonce: serverNonce, serverNonce: clientNonce }
      ]
      for (const other of others) {
        assert.isFalse(
          yield* verifyServer("agent-manager", key, other, server),
          JSON.stringify(other)
        )
        assert.isFalse(
          yield* verifyClient("agent-manager", key, other, client),
          JSON.stringify(other)
        )
      }
      assert.isFalse(
        yield* verifyServer("agent-manager", key, { ...exchange, clientNonce: unit("x") }, server)
      )

      // Under the token of another Agent Manager.
      const foreign = yield* keyOf(token.replace("a-", "b-"))
      assert.isFalse(yield* verifyServer("agent-manager", foreign, exchange, server))
      assert.isFalse(yield* verifyClient("agent-manager", foreign, exchange, client))
    }).pipe(Effect.provide(CryptoLive))
  )

  it.effect("cannot be used in the other direction", () =>
    Effect.gen(function* () {
      const key = yield* keyOf(token)
      // Whoever asks for challenges chooses the client's nonce, and gets the
      // Agent Manager's proofs over it. None of them opens a WebSocket.
      const server = yield* proveServer("agent-manager", key, {
        authority,
        clientNonce,
        serverNonce
      })
      for (const nonce of [clientNonce, serverNonce]) {
        assert.isFalse(
          yield* verifyClient("agent-manager", key, { authority, serverNonce: nonce }, server)
        )
      }
      const client = yield* proveClient("agent-manager", key, { authority, serverNonce })
      const exchange = { authority, clientNonce: serverNonce, serverNonce }
      assert.isFalse(yield* verifyServer("agent-manager", key, exchange, client))
    }).pipe(Effect.provide(CryptoLive))
  )

  it.effect("do not verify when they are not a proof at all", () =>
    Effect.gen(function* () {
      const key = yield* keyOf(token)
      const exchange = { authority, clientNonce, serverNonce }
      const proof = yield* proveClient("agent-manager", key, exchange)
      const changed = `${proof.startsWith("A") ? "B" : "A"}${proof.slice(1)}`
      for (const presented of [
        "",
        changed,
        proof.slice(1),
        `${proof}A`,
        `${proof}=`,
        ` ${proof}`,
        `${proof.slice(0, 20)}.${proof.slice(21)}`,
        unit("+")
      ]) {
        assert.isFalse(yield* verifyClient("agent-manager", key, exchange, presented), presented)
      }
    }).pipe(Effect.provide(CryptoLive))
  )

  it.effect("use nonces that are new each time, and as long as a proof", () =>
    Effect.gen(function* () {
      const nonces = new Set([yield* makeNonce, yield* makeNonce, yield* makeNonce])
      assert.strictEqual(nonces.size, 3)
      for (const nonce of nonces) assert.match(nonce, /^[A-Za-z0-9_-]{43}$/)
    }).pipe(Effect.provide(CryptoLive))
  )
})

describe("the challenge", () => {
  it("is asked for at the address of the RPC endpoint, over HTTP", () => {
    assert.strictEqual(
      challengeUrl("agent-manager", "ws://127.0.0.1:7420/rpc", clientNonce),
      `http://127.0.0.1:7420/access/challenge?client=${clientNonce}&service=agent-manager`
    )
    assert.strictEqual(
      challengeUrl("agent-manager", "wss://Kunkodo.example/rpc?x=1", clientNonce),
      `https://kunkodo.example/access/challenge?client=${clientNonce}&service=agent-manager`
    )
    assert.strictEqual(authorityOf("ws://127.0.0.1:7420/rpc"), "127.0.0.1:7420")
    assert.strictEqual(authorityOf("ws://LOCALHOST:80/rpc"), "localhost")
  })

  it.effect("is answered with a nonce and a proof, and with nothing malformed", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(AccessChallenge)
      const answer = { nonce: serverNonce, proof: unit("p") }
      assert.deepStrictEqual(yield* decode(answer), answer)
      for (const malformed of [
        {},
        { nonce: serverNonce },
        { nonce: serverNonce, proof: "" },
        { nonce: `${serverNonce}s`, proof: unit("p") },
        { nonce: serverNonce, proof: unit("p").slice(1) },
        { nonce: 1, proof: unit("p") }
      ]) {
        const error = yield* decode(malformed).pipe(Effect.flip)
        assert.strictEqual(error._tag, "SchemaError", JSON.stringify(malformed))
      }
    })
  )
})

describe("the proof in a WebSocket's subprotocols", () => {
  const proof = unit("p")
  const offered = subprotocolsWith(serverNonce, proof)

  it("is found in what a client offers, in any order and spacing", () => {
    assert.strictEqual(offered[0], rpcSubprotocol)
    const presented = { nonce: serverNonce, proof }
    assert.deepStrictEqual(presentedProof(offered.join(", ")), presented)
    assert.deepStrictEqual(presentedProof(offered.toReversed().join(",")), presented)
    assert.deepStrictEqual(presentedProof(` ${offered[1]} `), presented)
  })

  it("offers only names that a subprotocol may have", () => {
    // What RFC 6455 allows: the characters of an HTTP token.
    for (const name of subprotocolsWith("AZaz09-_", "AZaz09-_")) {
      assert.match(name, /^[A-Za-z0-9.\-_]+$/)
    }
  })

  it("is not found where none is offered, or a malformed one", () => {
    for (const header of [
      undefined,
      "",
      rpcSubprotocol,
      "kunkodo.proof.",
      `kunkodo.proof.${serverNonce}`,
      `kunkodo.proof.${serverNonce}.`,
      `kunkodo.proof..${proof}`,
      `kunkodo.proof.${serverNonce}.${proof}.${proof}`,
      `kunkodo.proof.${serverNonce.slice(1)}.${proof}`,
      `kunkodo.proof.${serverNonce}.${proof}p`,
      `kunkodo.proof.${serverNonce}${proof}`,
      // What carried the token itself, before it was kept off the wire.
      `kunkodo.token.${serverNonce}`
    ]) {
      assert.isUndefined(presentedProof(header), String(header))
    }
  })

  it("is not found where two are offered: one try for each connection", () => {
    const [, other] = subprotocolsWith(unit("x"), proof)
    assert.isUndefined(presentedProof(`${offered[1]}, ${other}`))
    assert.isUndefined(presentedProof(`${offered[1]}, ${offered[1]}`))
  })
})
