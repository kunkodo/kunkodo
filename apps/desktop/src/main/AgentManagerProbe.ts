import {
  type AccessUnproven,
  AgentManagerClient,
  CoordinatorClient,
  coordinatorRpcUrl,
  proveAccess,
  rpcUrl
} from "@kunkodo/client"
import { challengePath } from "@kunkodo/protocol"
import { Context, Effect, Layer, type Redacted } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpClient } from "effect/http"
import { DesktopConfig } from "./DesktopConfig.ts"

/**
 * What answers at the Agent Manager's address:
 *
 * - `Proven`: an Agent Manager that proved the token of this data directory,
 *   and its version (client decision 0008).
 * - `Unreachable`: no answer to the challenge: nothing listens, or what
 *   listens is slow or broken (`answers` tells the two apart).
 * - `Refused`: something that did not get through the exchange of proofs:
 *   `starting`, an Agent Manager that answers 503 until it has recovered;
 *   `challenge`, another answer that is not a challenge (another program);
 *   `listener`, a wrong proof (another program, or an Agent Manager of another
 *   data directory); `health`, no answer to `Health`.
 */
export type Answer =
  | { readonly _tag: "Proven"; readonly version: string }
  | { readonly _tag: "Unreachable" }
  | { readonly _tag: "Refused"; readonly step: AccessUnproven["step"] | "health" | "starting" }

/** How long an Agent Manager that proved the token has to answer `Health`. */
const healthTimeout = "10 seconds"
/** How long it has to take a `Shutdown`. That it stopped is seen at its port. */
const shutdownTimeout = "5 seconds"
/** How long anything at the address has to answer at all. */
const answerTimeout = "2 seconds"

/** Whether a request failed because nothing took the connection. */
export const isRefused = (error: unknown): boolean => {
  for (let cause = error, depth = 0; cause !== undefined && depth < 10; depth++) {
    if (typeof cause !== "object" || cause === null) return false
    if ((cause as { code?: unknown }).code === "ECONNREFUSED") return true
    cause = (cause as { cause?: unknown }).cause
  }
  return false
}

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

/**
 * The main process's look at the Agent Manager, before the page sends it
 * anything (client decision 0008). It goes through the same exchange of
 * proofs as the page (`@kunkodo/client`), so "is an Agent Manager answering?"
 * means one that proved the token, never one that answered `GET /` (client
 * decision 0012).
 */
export class AgentManagerProbe extends Context.Service<
  AgentManagerProbe,
  {
    /** Proves the token to what answers, and asks it for its version. */
    readonly check: (token: Redacted.Redacted<string>) => Effect.Effect<Answer>
    /**
     * Whether anything takes a connection at the address, with or without the
     * token. Only a refused connection is `false`: a slow answer is `true`.
     */
    readonly answers: Effect.Effect<boolean>
    /**
     * Asks the Agent Manager that proved the token to stop. Its answer can be
     * lost as it closes the connection, so the caller watches `answers`.
     */
    readonly shutdown: (token: Redacted.Redacted<string>) => Effect.Effect<void>
  }
>()("kunkodo/desktop/AgentManagerProbe") {
  static readonly layerNoDeps = Layer.effect(
    AgentManagerProbe,
    Effect.gen(function* () {
      const { url, service } = yield* DesktopConfig
      const http = yield* HttpClient.HttpClient
      const context = yield* Effect.context<
        HttpClient.HttpClient | Mac.Mac | SecureRandom.SecureRandom
      >()
      const rpc = service === "agent-manager" ? rpcUrl(url) : coordinatorRpcUrl(url)

      /** A client of the Agent Manager for one call, closed after it. */
      const withClient = <A, E>(
        token: Redacted.Redacted<string>,
        use: (
          client: Pick<typeof AgentManagerClient.Service, "Health" | "Shutdown">
        ) => Effect.Effect<A, E>
      ) =>
        Effect.gen(function* () {
          if (service === "agent-manager") {
            const built = yield* Layer.build(AgentManagerClient.layer({ url: rpc, token }))
            return yield* use(Context.get(built, AgentManagerClient))
          }
          const built = yield* Layer.build(CoordinatorClient.layer({ url: rpc, token }))
          return yield* use(Context.get(built, CoordinatorClient))
        }).pipe(Effect.scoped)

      /** Whether the challenge is answered 503, as an Agent Manager that is starting answers it. */
      const starting = http.get(`${url}${challengePath}`).pipe(
        Effect.map((response) => response.status === 503),
        Effect.catch(() => Effect.succeed(false)),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeoutOption(answerTimeout),
        Effect.map((found) => found._tag === "Some" && found.value)
      )

      const check = Effect.fn("AgentManagerProbe.check")(function* (
        token: Redacted.Redacted<string>
      ) {
        const proved = yield* proveAccess(service, rpc, token).pipe(
          Effect.provide(context),
          Effect.result
        )
        if (proved._tag === "Failure") {
          const { step, unreachable } = proved.failure
          if (unreachable === true) return { _tag: "Unreachable" } as const
          // An Agent Manager answers 503 until it has recovered; any other bad
          // answer is from something else.
          if (step === "challenge" && (yield* starting)) {
            return { _tag: "Refused", step: "starting" } as const
          }
          return { _tag: "Refused", step } as const
        }
        const health = yield* withClient(token, (client) => client.Health()).pipe(
          Effect.timeoutOption(healthTimeout),
          // A broken connection, as much as a silent one, is no answer.
          Effect.catch(() => Effect.succeedNone)
        )
        return health._tag === "Some"
          ? ({ _tag: "Proven", version: health.value.version } as const)
          : ({ _tag: "Refused", step: "health" } as const)
      })

      // Only a refused connection is silence. A slow answer, or a broken one,
      // is still something at the port: one that is stopping, say, which may
      // still hold the data directory.
      const answers = http.get(url).pipe(
        Effect.as(true),
        Effect.catch((error) => Effect.succeed(!isRefused(error))),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeoutOption(answerTimeout),
        Effect.map((answered) => answered._tag === "None" || answered.value),
        Effect.withSpan("AgentManagerProbe.answers")
      )

      const shutdown = Effect.fn("AgentManagerProbe.shutdown")(function* (
        token: Redacted.Redacted<string>
      ) {
        yield* withClient(token, (client) => client.Shutdown()).pipe(
          Effect.timeoutOption(shutdownTimeout),
          // The answer is lost when the connection closes first; the caller
          // watches the port, which is what counts.
          Effect.ignore
        )
      })

      return AgentManagerProbe.of({ check, answers, shutdown })
    })
  )

  /** Over the runtime's `fetch`, `WebSocket` and Web Crypto. */
  static readonly layer = AgentManagerProbe.layerNoDeps.pipe(
    Layer.provide([FetchHttpClient.layer, CryptoLive])
  )
}
