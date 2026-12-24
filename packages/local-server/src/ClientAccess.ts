import { ensureClientToken } from "@kunkodo/data-directory"
import {
  type AccessChallenge,
  type AccessProofService,
  type AccessService,
  type AccessKey,
  type MachineId,
  type ManagerId,
  type MemberId,
  accessKey,
  challengeLifetime,
  makeNonce,
  proveServer,
  verifyClient
} from "@kunkodo/protocol"
import { Clock, Context, Duration, Effect, Layer, type Redacted } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { SqlClient } from "effect/sql"
import type { MachinePrincipal } from "./ConnectionPrincipal.ts"

/**
 * How many challenges can wait for their proof at a time. Asking for one needs
 * no token, so anything on this machine can ask for any number: each takes a
 * few dozen bytes for half a minute, and beyond this many the oldest goes. A
 * client proves within moments of asking, so to push its challenge out, a
 * flood has to make this many in that time.
 */
const mostChallenges = 1024

export interface AccessOptions {
  readonly capacity?: number
  readonly lifetime?: Duration.Input
  /**
   * The credential of an enrolled machine, or `undefined` for one that is
   * unknown or revoked. `unavailable` when that could not be found out, which
   * lets nobody in and says nothing of the machine.
   */
  readonly machineCredential?: (id: MachineId) => Effect.Effect<
    | {
        readonly memberId: MemberId
        readonly secret: Redacted.Redacted<string>
        readonly managerId?: ManagerId
      }
    | "unavailable"
    | undefined
  >
}

/**
 * Lets in the clients that have the client token (client decision 0004), and
 * shows them which service answers, without the token ever leaving
 * either of them (`ClientAccess.ts` in `@kunkodo/protocol` has the exchange).
 *
 * The token is in a file in the data directory that only the engineer's own
 * user can read (`@kunkodo/data-directory`), so other users of the machine
 * cannot connect, which no check of a header can see to. It is taken once, at
 * the start, and is the same for as long as its file is left alone. Nothing
 * here logs it or hands it out.
 */
export class ClientAccess extends Context.Service<
  ClientAccess,
  {
    /**
     * Answers a client's nonce with a nonce of its own, and with the proof
     * that this is the service that the client dialled, at `authority`.
     */
    readonly challenge: (
      authority: string,
      clientNonce: string,
      legacy?: boolean
    ) => Effect.Effect<AccessChallenge>
    /** As `challenge`, or what `machineCredential` says of a machine without one. */
    readonly machineChallenge: (
      authority: string,
      clientNonce: string,
      id: MachineId
    ) => Effect.Effect<AccessChallenge | "unavailable" | undefined>
    /**
     * Whether a client proved that it has the token, over a nonce that was
     * made here, not too long ago, and has not been presented before. A nonce
     * is good for one try, whatever comes of it.
     */
    readonly admits: (
      authority: string,
      presented: { readonly nonce: string; readonly proof: string }
    ) => Effect.Effect<"admitted" | "unknown" | "wrong" | "unavailable" | MachinePrincipal>
  }
>()("kunkodo/local-server/ClientAccess") {
  /** For a token that is known, as a test's is. Needs a `Mac` and a `SecureRandom`. */
  static readonly layerWith = (
    service: AccessService,
    token: Redacted.Redacted<string>,
    options: AccessOptions = {}
  ) =>
    Layer.effect(
      ClientAccess,
      Effect.gen(function* () {
        const mac = yield* Mac.Mac
        const random = yield* SecureRandom.SecureRandom
        // The token is one that the file may hold, so it makes a key.
        const key = yield* accessKey(token).pipe(Effect.orDie)
        const capacity = options.capacity ?? mostChallenges
        const lifetime =
          BigInt(Duration.toMillis(options.lifetime ?? challengeLifetime)) * BigInt(1_000_000)
        // The nonces that wait for their proof, with when each runs out, in the
        // order in which they were made, which is the order in which they run
        // out. Gone with the process: a restart ends every exchange.
        //
        // By the clock that only runs forward, in nanoseconds. Setting the time
        // of day back would give a nonce more time, and put those made after
        // it ahead of it in that order.
        const waiting = new Map<
          string,
          {
            expires: bigint
            authority: string
            proofService: AccessProofService
            machine: MachinePrincipal | undefined
          }
        >()

        const issue = Effect.fn("ClientAccess.issue")(
          function* (
            authority: string,
            clientNonce: string,
            proofService: AccessProofService,
            proofKey: AccessKey,
            machine: MachinePrincipal | undefined
          ) {
            const serverNonce = yield* makeNonce
            // HMAC with a key that was made for it does not fail.
            const proof = yield* Effect.orDie(
              proveServer(proofService, proofKey, { authority, clientNonce, serverNonce })
            )
            const now = yield* Clock.monotonicTimeNanos
            for (const [nonce, { expires }] of waiting) {
              if (expires > now && waiting.size < capacity) break
              waiting.delete(nonce)
            }
            waiting.set(serverNonce, { expires: now + lifetime, authority, proofService, machine })
            return { nonce: serverNonce, proof }
          },
          Effect.provideService(Mac.Mac, mac),
          Effect.provideService(SecureRandom.SecureRandom, random)
        )

        const challenge = (authority: string, clientNonce: string, legacy = false) =>
          issue(
            authority,
            clientNonce,
            legacy && service === "agent-manager" ? "legacy-agent-manager" : service,
            key,
            undefined
          )

        const machineChallenge = Effect.fn("ClientAccess.machineChallenge")(
          function* (authority: string, clientNonce: string, machineId: MachineId) {
            const credential = yield* options.machineCredential?.(machineId) ?? Effect.undefined
            if (credential === undefined || credential === "unavailable") return credential
            const proofKey = yield* accessKey(credential.secret).pipe(Effect.orDie)
            return yield* issue(authority, clientNonce, service, proofKey, {
              type: "machine",
              machineId,
              memberId: credential.memberId,
              ...(credential.managerId === undefined ? {} : { managerId: credential.managerId })
            })
          },
          Effect.provideService(Mac.Mac, mac)
        )

        const admits = Effect.fn("ClientAccess.admits")(
          function* (
            authority: string,
            presented: { readonly nonce: string; readonly proof: string }
          ) {
            const pending = waiting.get(presented.nonce)
            waiting.delete(presented.nonce)
            if (pending === undefined || pending.expires <= (yield* Clock.monotonicTimeNanos)) {
              return "unknown" as const
            }
            if (pending.authority !== authority) return "wrong" as const
            let proofKey = key
            if (pending.machine !== undefined) {
              const credential = yield* (
                options.machineCredential?.(pending.machine.machineId) ?? Effect.undefined
              )
              if (credential === "unavailable") return credential
              if (credential?.memberId !== pending.machine.memberId) return "unknown" as const
              proofKey = yield* accessKey(credential.secret).pipe(Effect.orDie)
            }
            const proved = yield* Effect.orDie(
              verifyClient(
                pending.proofService,
                proofKey,
                { authority, serverNonce: presented.nonce },
                presented.proof
              )
            )
            return proved ? (pending.machine ?? ("admitted" as const)) : ("wrong" as const)
          },
          Effect.provideService(Mac.Mac, mac)
        )

        return ClientAccess.of({ challenge, machineChallenge, admits })
      })
    )

  /** Supply the database after it has taken its exclusive lock. */
  static readonly layer = <R>(
    service: AccessService,
    directory: Effect.Effect<string, never, R>,
    options?: AccessOptions
  ) =>
    Layer.unwrap(
      Effect.gen(function* () {
        // The process that holds the lock owns the token file. A second start
        // fails before it can replace the token that the first one checks.
        yield* SqlClient.SqlClient
        const token = yield* ensureClientToken(yield* directory)
        return ClientAccess.layerWith(service, token, options)
      })
    ).pipe(Layer.provide(Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))))
}
