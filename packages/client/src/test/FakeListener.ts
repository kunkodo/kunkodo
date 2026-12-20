// Test support: what answers a client's request for a challenge, in place of
// the network. Only the tests import this.
import {
  type AccessChallenge,
  type AccessProofService,
  accessKey,
  authorityOf,
  challengeParameter,
  makeNonce,
  presentedProof,
  proveServer,
  verifyClient
} from "@kunkodo/protocol"
import { Effect, Layer, Redacted } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { HttpClient, HttpClientResponse } from "effect/http"

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

/**
 * What a listener says to a request: a status, headers and a body, which can
 * be a stream of its own making, or nothing, ever.
 */
export type Answer =
  | {
      readonly status?: number
      readonly headers?: Record<string, string>
      readonly body: unknown
    }
  | "never"

export interface Asked {
  readonly url: string
  readonly headers: Record<string, string>
  /** The nonce that the client sent, if it sent one as it should. */
  readonly clientNonce: string | undefined
}

/**
 * A listener at the Agent Manager's address, as a client's requests see it.
 * `answer` decides what it says to each request, from what an Agent Manager
 * with `token` would say.
 */
export const fakeListener = (
  answer: (honest: AccessChallenge, asked: Asked) => Answer = (honest) => ({ body: honest }),
  service: AccessProofService = "agent-manager"
) => {
  const state = { token: "the-token-of-the-agent-manager_0123456789AB" }
  const asked: Array<Asked> = []
  /** The nonces that it gave out, with the address they were asked at. */
  const issued = new Map<string, string>()

  const layer = Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const crypto = yield* Layer.build(CryptoLive)
      return HttpClient.make((request, url) =>
        Effect.gen(function* () {
          const clientNonce = url.searchParams.get(challengeParameter) ?? undefined
          const entry = { url: url.href, headers: { ...request.headers }, clientNonce }
          asked.push(entry)
          const key = yield* accessKey(Redacted.make(state.token))
          const serverNonce = yield* makeNonce
          const exchange = { authority: url.host, clientNonce: clientNonce ?? "", serverNonce }
          const honest = { nonce: serverNonce, proof: yield* proveServer(service, key, exchange) }
          const said = answer(honest, entry)
          if (said === "never") return yield* Effect.never
          if (said.body === honest) issued.set(serverNonce, url.host)
          const body =
            typeof said.body === "string" || said.body instanceof ReadableStream
              ? said.body
              : JSON.stringify(said.body)
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { status: said.status ?? 200, headers: said.headers ?? {} })
          )
        }).pipe(Effect.provide(crypto), Effect.orDie)
      )
    })
  )

  /**
   * Whether the subprotocols of a WebSocket prove the token, for a nonce that
   * this listener gave out and has not been shown before, as the Agent Manager
   * checks it.
   */
  const admits = (url: string, offered: ReadonlyArray<string> | undefined) =>
    Effect.gen(function* () {
      const presented = presentedProof(offered?.join(", "))
      if (presented === undefined) return false
      const authority = issued.get(presented.nonce)
      issued.delete(presented.nonce)
      if (authority !== authorityOf(url)) return false
      const key = yield* accessKey(Redacted.make(state.token))
      const exchange = { authority, serverNonce: presented.nonce }
      return yield* verifyClient(service, key, exchange, presented.proof)
    }).pipe(Effect.provide(CryptoLive), Effect.orDie)

  return { layer, asked, admits, state }
}
