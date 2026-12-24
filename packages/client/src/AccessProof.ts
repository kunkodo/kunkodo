import {
  AccessChallenge,
  machineRefusedHeader,
  type AccessProofService,
  type AccessService,
  accessKey,
  authorityOf,
  challengeUrl,
  type MachineId,
  makeNonce,
  proveClient,
  subprotocolsWith,
  verifyServer
} from "@kunkodo/protocol"
import { Effect, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"

/**
 * A machine's credential at a Coordinator it is enrolled with (team-coordinator
 * 0003): its secret takes the token's place, and its id, which the challenge
 * names, says whose secret it is.
 */
export interface MachineAccess {
  readonly machineId: MachineId
  readonly secret: Redacted.Redacted<string>
}

/** What a client proves that it has: the service's token, or its machine's secret. */
export type AccessSecret = Redacted.Redacted<string> | MachineAccess

/**
 * A service's client token (client decision 0004), or how to get it.
 *
 * The service keeps it in a file that only a program of the engineer's
 * can read, so this package, which runs in pages too, is given it by its host:
 * the desktop app's page gets it from its main process. Give an effect where
 * the token can change, which it does only when the service restarts:
 * it is run again for every connection, so a client that was refused with an
 * old token connects with the new one by itself. An enrolled machine has its
 * own secret instead (`MachineAccess`).
 */
export type ClientToken<E = never> = AccessSecret | Effect.Effect<AccessSecret, E>

/**
 * Why a connection to the service did not complete.
 * It says where the exchange stopped and nothing of what was in it: not the
 * token, and not what the host or the listener answered.
 */
export class AccessUnproven extends Schema.TaggedError<
  AccessUnproven,
  { readonly brand: unique symbol }
>()("AccessUnproven", {
  step: Schema.Literals(["token", "challenge", "listener"]),
  unreachable: Schema.optionalKey(Schema.Literal(true)),
  revoked: Schema.optionalKey(Schema.Literal(true))
}) {
  override get message() {
    switch (this.step) {
      case "token":
        return "The client token could not be had from the host, or is not one."
      case "challenge":
        return "The service did not answer the request for a challenge: it is not running, or something else listens at its address."
      case "listener":
        return "What listens at the service's address did not prove that it has the client token."
    }
  }
}

const step = (name: AccessUnproven["step"]) => () => new AccessUnproven({ step: name })

/** How long a listener has to answer the challenge. */
const challengeTimeout = "10 seconds"

/**
 * How much of an answer is read: a few times what a challenge takes. What
 * answers has proved nothing yet, and could send any amount.
 */
const mostBytes = 512

/**
 * For the runtime's `fetch`: the listener's answer counts, and not that of a
 * place it sends the client on to. Nothing of the page's goes with the
 * request, and nothing of the answer is kept.
 */
const asAsked: RequestInit = { redirect: "error", credentials: "omit", cache: "no-store" }

/**
 * Reads the answer to a request for a challenge, and no more of it than a
 * challenge can be: it stops at the first piece that takes it past that.
 */
const readChallenge = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse
) {
  // What it says of its length is no promise, so the bytes are counted too.
  if (Number(response.headers["content-length"] ?? 0) > mostBytes) {
    return yield* new AccessUnproven({ step: "challenge" })
  }
  const pieces = yield* response.stream.pipe(
    Stream.mapAccum(
      () => 0,
      (before, bytes: Uint8Array) => {
        const read = before + bytes.length
        return [read, [{ read, bytes }]] as const
      }
    ),
    Stream.takeUntil(({ read }) => read > mostBytes),
    Stream.runCollect
  )
  const length = pieces.at(-1)?.read ?? 0
  if (length > mostBytes) return yield* new AccessUnproven({ step: "challenge" })
  const body = new Uint8Array(length)
  for (const { read, bytes } of pieces) body.set(bytes, read - bytes.length)
  return yield* Schema.decodeEffect(Schema.fromJsonString(AccessChallenge))(
    new TextDecoder().decode(body)
  )
})

/**
 * Shows the client that the expected service listens at a URL, and returns the
 * subprotocols with which the client then proves itself to it
 * (`ClientAccess.ts` in `@kunkodo/protocol` has the exchange).
 *
 * The token goes nowhere. What listens gets a random number, and has to answer
 * with a proof that only a program with the token can make. Unless it does,
 * this fails, and no WebSocket is opened: a program that took the Agent
 * Manager's port while it was down learns nothing that it could use later.
 *
 * It can be interrupted at any point, as when its client goes away while the
 * host or the listener takes its time.
 *
 * **What it does not show.** The proof is about what answered this request,
 * not about what takes the WebSocket that is opened next: the two are separate
 * connections. Should the Agent Manager die in the moments between them, and
 * another program take its port, that program gets the WebSocket, and with it
 * the calls that the client had waiting. It gets nothing to keep: the client's
 * proof is for a nonce of the process that died, and opens nothing on the
 * Agent Manager that starts next. That gap is accepted (client decision 0004).
 */
export const proveAccess = Effect.fn("proveAccess")(function* <E>(
  service: AccessService,
  url: string,
  token: ClientToken<E>
) {
  const http = yield* HttpClient.HttpClient

  // Without their causes: a host's failure and a runtime's can quote anything.
  const current = yield* (Effect.isEffect(token) ? token : Effect.succeed(token)).pipe(
    Effect.mapError(step("token"))
  )
  const { machineId, secret } = Redacted.isRedacted(current)
    ? { machineId: undefined, secret: current }
    : current
  const key = yield* accessKey(secret).pipe(Effect.mapError(step("token")))
  const authority = authorityOf(url)
  const clientNonce = yield* makeNonce

  const challenge = yield* http.get(challengeUrl(service, url, clientNonce, machineId)).pipe(
    Effect.mapError(() => new AccessUnproven({ step: "challenge", unreachable: true })),
    Effect.flatMap(
      Effect.fnUntraced(function* (response) {
        if (
          machineId !== undefined &&
          response.status === 401 &&
          response.headers[machineRefusedHeader] === "1"
        )
          return yield* new AccessUnproven({ step: "challenge", revoked: true })
        // The Coordinator cannot check the machine now, or its proxy cannot
        // reach it: no answer, as from one that is not running.
        if (machineId !== undefined && response.status === 503)
          return yield* new AccessUnproven({ step: "challenge", unreachable: true })
        return yield* HttpClientResponse.filterStatusOk(response)
      })
    ),
    Effect.flatMap(readChallenge),
    // A page may send no header of its own without the server's leave.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(FetchHttpClient.RequestInit, asAsked),
    Effect.timeoutOrElse({
      duration: challengeTimeout,
      orElse: () => Effect.fail(new AccessUnproven({ step: "challenge", unreachable: true }))
    }),
    Effect.mapError((error) => (error instanceof AccessUnproven ? error : step("challenge")()))
  )
  const exchange = { authority, clientNonce, serverNonce: challenge.nonce }
  const verifies = (proofService: AccessProofService) =>
    verifyServer(proofService, key, exchange, challenge.proof).pipe(
      Effect.mapError(step("listener"))
    )
  let proofService: AccessProofService = service
  if (!(yield* verifies(service))) {
    // Agent Manager 0.1 ignores the service query parameter and answers with
    // its original label. It still has to prove the same token and address.
    if (service !== "agent-manager" || !(yield* verifies("legacy-agent-manager"))) {
      return yield* new AccessUnproven({ step: "listener" })
    }
    proofService = "legacy-agent-manager"
  }

  const proof = yield* proveClient(proofService, key, exchange).pipe(Effect.mapError(step("token")))
  return subprotocolsWith(challenge.nonce, proof)
})
