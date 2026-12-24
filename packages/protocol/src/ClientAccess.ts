import { Effect, Redacted, Result, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import type { MachineId } from "./Ids.ts"

/**
 * How a client and the Agent Manager show each other that they may talk
 * (client decision 0004). The Agent Manager keeps a secret token in a file
 * that only the engineer's own user can read, and a client is a program that
 * read it.
 *
 * The token itself never travels. Whoever listens on the Agent Manager's port
 * while it is down would be handed it, and could use it once the Agent Manager
 * is back. Each side proves instead that it has the token, in two requests,
 * both before any RPC is read:
 *
 * 1. The client asks for a challenge, with a nonce of its own. The Agent
 *    Manager answers with a nonce of its own and a proof over both. A client
 *    that cannot verify that proof stops there: what listens has no token, and
 *    has been sent nothing but a random number.
 * 2. The client opens the RPC WebSocket and offers two subprotocols: the RPC's
 *    own name, and one that carries the Agent Manager's nonce with a proof
 *    over it. The Agent Manager takes a nonce once, and only for a short while
 *    after it made it, and answers with the RPC's name.
 *
 * A proof is an HMAC-SHA256 under the token. It is no use for anything else:
 * each covers a label for its direction and its service, along with the
 * address that the client dialled.
 * Nonces and proofs are 32 bytes each, written as 43 characters of base64url.
 */

/** The origin of the desktop app's page (client decision 0002). */
export const desktopOrigin = "kunkodo://app"

/**
 * The subprotocol of the RPC WebSocket. The Agent Manager answers with it:
 * Chromium and Node end a connection whose server chose none of what they
 * offered.
 */
export const rpcSubprotocol = "kunkodo.rpc"

/** Where a client asks for a challenge, with its nonce as `?client=`. No proof is needed there. */
export const challengePath = "/access/challenge"
export const challengeParameter = "client"
export const accessServiceParameter = "service"
export const machineParameter = "machine"
/** Identifies the Coordinator’s refusal of an enrolled-machine challenge. */
export const machineRefusedHeader = "kunkodo-machine-refused"

export type AccessService = "agent-manager" | "workstream-coordinator"

/** The original labels belong exclusively to the Agent Manager 0.1 exchange. */
export type AccessProofService = AccessService | "legacy-agent-manager"

/** How long the Agent Manager takes a proof over a nonce that it made. */
export const challengeLifetime = "30 seconds"

const proofPrefix = "kunkodo.proof."
const label = (service: AccessProofService, direction: "server" | "client") =>
  service === "legacy-agent-manager" ? `kunkodo-${direction}` : `kunkodo-${direction}:${service}`

const unit = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/, { expected: "32 bytes as 43 characters of base64url" })
)
const isUnit = Schema.is(unit)

/** 32 random bytes that one side made for one exchange. */
export const AccessNonce = unit
/** An HMAC-SHA256 under the token. */
export const AccessProof = unit

/** What the Agent Manager answers a request for a challenge with, as JSON. */
export const AccessChallenge = Schema.Struct({
  /** Its own nonce, to prove the token over when the WebSocket is opened. */
  nonce: AccessNonce,
  /** Its proof that it has the token, over the client's nonce and its own. */
  proof: AccessProof
})
export type AccessChallenge = typeof AccessChallenge.Type

export const makeNonce = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom
  return Base64Url.encode(yield* random.randomBytes(32))
})

/** The key of every proof: the token's characters as they are in its file. */
export const accessKey = (token: Redacted.Redacted<string>) =>
  Mac.key(Mac.hmacSha256, new TextEncoder().encode(Redacted.value(token)))
export type AccessKey = Effect.Success<ReturnType<typeof accessKey>>

/**
 * The address that a client dials, as its URL has it and as the `Host` header
 * of its requests says: a name and a port, such as `127.0.0.1:7420`.
 */
export const authorityOf = (url: string): string => new URL(url).host

/** Where to ask for the challenge of an RPC endpoint, such as `ws://127.0.0.1:7420/rpc`. */
export const challengeUrl = (
  service: AccessService,
  rpcUrl: string,
  clientNonce: string,
  machineId?: MachineId
): string => {
  const url = new URL(rpcUrl)
  const scheme = url.protocol === "wss:" ? "https:" : "http:"
  const query = new URLSearchParams({
    [challengeParameter]: clientNonce,
    [accessServiceParameter]: service
  })
  if (machineId !== undefined) query.set(machineParameter, machineId)
  return `${scheme}//${url.host}${challengePath}?${query}`
}

// No part can hold a line break, so the parts cannot run into each other.
const lines = (...parts: ReadonlyArray<string>) => new TextEncoder().encode(parts.join("\n"))

interface ServerExchange {
  readonly authority: string
  readonly clientNonce: string
  readonly serverNonce: string
}
interface ClientExchange {
  readonly authority: string
  readonly serverNonce: string
}

const serverMessage = (
  service: AccessProofService,
  { authority, clientNonce, serverNonce }: ServerExchange
) => lines(label(service, "server"), authority, clientNonce, serverNonce)
const clientMessage = (service: AccessProofService, { authority, serverNonce }: ClientExchange) =>
  lines(label(service, "client"), authority, serverNonce)

const prove = Effect.fnUntraced(function* (key: AccessKey, message: Uint8Array) {
  const mac = yield* Mac.Mac
  return Base64Url.encode(yield* mac.sign(key, message))
})

/** In constant time, whatever is presented. */
const verify = Effect.fnUntraced(function* (key: AccessKey, message: Uint8Array, proof: string) {
  const mac = yield* Mac.Mac
  const tag = isUnit(proof) ? Base64Url.decode(proof) : undefined
  if (tag === undefined || Result.isFailure(tag)) return false
  return yield* mac.verify(key, tag.success, message)
})

/** The service's proof, for the answer to a challenge. */
export const proveServer = (
  service: AccessProofService,
  key: AccessKey,
  exchange: ServerExchange
) => prove(key, serverMessage(service, exchange))
/** Whether what answered a challenge has the token. */
export const verifyServer = (
  service: AccessProofService,
  key: AccessKey,
  exchange: ServerExchange,
  proof: string
) => verify(key, serverMessage(service, exchange), proof)
/** A client's proof, for the WebSocket that it opens. */
export const proveClient = (
  service: AccessProofService,
  key: AccessKey,
  exchange: ClientExchange
) => prove(key, clientMessage(service, exchange))
/** Whether what opens a WebSocket has the token. */
export const verifyClient = (
  service: AccessProofService,
  key: AccessKey,
  exchange: ClientExchange,
  proof: string
) => verify(key, clientMessage(service, exchange), proof)

/** What a client offers as the subprotocols of its WebSocket. */
export const subprotocolsWith = (serverNonce: string, proof: string): [string, string] => [
  rpcSubprotocol,
  `${proofPrefix}${serverNonce}.${proof}`
]

/**
 * The nonce and the proof that a `Sec-WebSocket-Protocol` header presents, if
 * it presents exactly one pair, and well-formed. A client gets one try for
 * each connection.
 */
export const presentedProof = (
  header: string | undefined
): { readonly nonce: string; readonly proof: string } | undefined => {
  if (header === undefined) return undefined
  const presented = header
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.startsWith(proofPrefix))
  if (presented.length !== 1) return undefined
  const [nonce, proof, ...rest] = (presented[0] ?? "").slice(proofPrefix.length).split(".")
  return isUnit(nonce) && isUnit(proof) && rest.length === 0 ? { nonce, proof } : undefined
}
