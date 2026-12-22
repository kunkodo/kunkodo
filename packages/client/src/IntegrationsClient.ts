import {
  anyJiraSite,
  ClientCoordinatorRpcs,
  forgeItemRefOf,
  ForgeTokenInput,
  ForgeTokenRejected,
  type IntegrationKey,
  type JiraSites,
  recogniseLink,
  StoreError
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { store, type Store } from "./Feed.ts"
import type { Coordinator, CoordinatorRuntime } from "./WorkstreamCollections.ts"

type SetToken = Parameters<Coordinator["SetForgeToken"]>[0]
type IntegrationList = Effect.Success<ReturnType<Coordinator["ListIntegrations"]>>

export type IntegrationAction = IntegrationKey & { readonly type: "set-token" | "remove-token" }
const problems = Schema.Literals([
  "refused",
  "unreachable",
  "unexpected",
  "rate_limited",
  "cloud_id_needed",
  "other_provider"
])

export interface IntegrationsState {
  readonly snapshot?: IntegrationList
  readonly status: "idle" | "loading" | "ready" | "failed"
}

/** Only a listing from the Coordinator establishes an added Jira site. */
export const listedJiraSites = (
  snapshot: IntegrationsState["snapshot"]
): ReadonlySet<string> | undefined =>
  snapshot &&
  new Set(
    snapshot.integrations.filter(({ provider }) => provider === "jira").map(({ host }) => host)
  )

export type JiraSiteRecognition<A> =
  | { readonly type: "known"; readonly value: A }
  | { readonly type: "sites-unknown" }

export class IntegrationActionFailed extends Schema.TaggedError<
  IntegrationActionFailed,
  { readonly brand: unique symbol }
>()("IntegrationActionFailed", {
  outcome: Schema.Literals(["busy", "invalid", "rejected", "reply-unconfirmed"]),
  problem: Schema.optionalKey(problems)
}) {}

const isRefusal = Schema.is(ForgeTokenRejected)
const isStoreError = Schema.is(StoreError)
const knownProblem = Schema.is(problems)

export function integrationsClient(runtime: CoordinatorRuntime, reconnect?: Store<number>) {
  const state = store<IntegrationsState>({ status: "idle" })
  const pending = store<readonly IntegrationAction[]>([])
  const writes = new Map<string, IntegrationAction>()
  const readers = new Set<object>()
  let started = false
  let generation = 0
  let unwatch: (() => void) | undefined
  let currentRead: AbortController | undefined
  let retryWait: AbortController | undefined

  function recognise<A>(
    target: string,
    read: (target: string, sites?: JiraSites) => A
  ): JiraSiteRecognition<A> {
    const sites = listedJiraSites(state.view.getSnapshot().snapshot)
    if (sites === undefined) {
      const item = forgeItemRefOf(target)
      // A site configuration can add a Jira item or replace Gitea recognition.
      if (
        item?.forge.provider === "gitea" ||
        (item === undefined && forgeItemRefOf(target, anyJiraSite) !== undefined)
      ) {
        return { type: "sites-unknown" }
      }
    }
    return { type: "known", value: read(target, sites) }
  }

  const listIntegrations = (signal?: AbortSignal) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const rpc = yield* CoordinatorClient
        return yield* rpc.ListIntegrations({})
      }).pipe(Effect.timeout("10 seconds")),
      { signal }
    )

  function cancelRead() {
    currentRead?.abort()
    currentRead = undefined
    retryWait?.abort()
    retryWait = undefined
  }

  function retryInitialRead(delay: number) {
    const wait = new AbortController()
    retryWait = wait
    void runtime.runPromise(Effect.sleep(delay), { signal: wait.signal }).then(
      () => {
        if (retryWait === wait) refresh(false, Math.min(delay * 2, 30_000))
      },
      () => {
        if (retryWait === wait) retryWait = undefined
      }
    )
  }

  function refresh(afterWrite = false, retryDelay = 1_000) {
    cancelRead()
    if (!started && readers.size === 0 && !afterWrite) return
    const read = new AbortController()
    currentRead = read
    state.set({ ...state.view.getSnapshot(), status: "loading" })
    void listIntegrations(read.signal).then(
      (snapshot) => {
        if (currentRead !== read) return
        currentRead = undefined
        state.set({ snapshot, status: "ready" })
      },
      () => {
        if (currentRead !== read) return
        currentRead = undefined
        state.set({ ...state.view.getSnapshot(), status: "failed" })
        if (
          started &&
          currentRead === undefined &&
          state.view.getSnapshot().snapshot === undefined
        ) {
          retryInitialRead(retryDelay)
        }
      }
    )
  }

  function watchReconnect() {
    unwatch ??= reconnect?.subscribe(() => refresh())
  }

  function stopReading() {
    unwatch?.()
    unwatch = undefined
    cancelRead()
  }

  async function changeToken<A, E>(
    { provider, host }: IntegrationKey,
    type: IntegrationAction["type"],
    send: (rpc: Coordinator) => Effect.Effect<A, E>
  ) {
    if (writes.has(host)) throw new IntegrationActionFailed({ outcome: "busy" })
    const submittedIn = generation
    writes.set(host, { provider, host, type })
    cancelRead()
    pending.set([...writes.values()])
    try {
      return await runtime.runPromise(
        Effect.gen(function* () {
          const rpc = yield* CoordinatorClient
          return yield* send(rpc)
        }).pipe(Effect.timeout("15 seconds"))
      )
    } catch (cause) {
      // Validation and transport errors can include the submitted payload.
      // Expose only the outcome and the protocol's known refusal reasons.
      if (cause instanceof IntegrationActionFailed) throw cause
      if (isRefusal(cause)) {
        const { problem } = cause
        throw new IntegrationActionFailed({
          outcome: "rejected",
          ...(knownProblem(problem) ? { problem } : {})
        })
      }
      throw new IntegrationActionFailed({
        outcome: isStoreError(cause) ? "rejected" : "reply-unconfirmed"
      })
    } finally {
      writes.delete(host)
      pending.set([...writes.values()])
      if (generation === submittedIn) refresh(true)
    }
  }

  return {
    start() {
      started = true
      watchReconnect()
      if (currentRead === undefined) refresh()
    },
    client: {
      integrations: state.view,
      pendingIntegrations: pending.view,
      recogniseLink: (target: string) => recognise(target, recogniseLink),
      forgeItemRefOf: (target: string) => recognise(target, forgeItemRefOf),
      listIntegrations,
      /** Refresh the list on open, sharing a read already under way. */
      openIntegrations() {
        watchReconnect()
        const reader = {}
        readers.add(reader)
        // Views opened together share the read under way.
        if (currentRead === undefined) refresh()
        return () => {
          if (readers.delete(reader) && readers.size === 0 && !started) stopReading()
        }
      },
      /** Reads the list again, in place of any read under way. */
      refreshIntegrations: () => refresh(),
      setForgeToken({ provider, host, token, email, cloudId }: SetToken) {
        const input = {
          provider,
          host,
          token,
          ...(email === undefined ? {} : { email }),
          ...(cloudId === undefined ? {} : { cloudId })
        }
        return changeToken(input, "set-token", (rpc) =>
          Effect.gen(function* () {
            // Validate before sending and discard the encoded value and any
            // issue that includes the secret.
            yield* Schema.encodeEffect(ForgeTokenInput)(input).pipe(
              Effect.mapError(() => new IntegrationActionFailed({ outcome: "invalid" }))
            )
            return yield* rpc.SetForgeToken(input)
          })
        )
      },
      removeForgeToken({ provider, host }: IntegrationKey) {
        const input = { provider, host }
        return changeToken(input, "remove-token", (rpc) =>
          Effect.gen(function* () {
            yield* Schema.encodeUnknownEffect(
              ClientCoordinatorRpcs.requests.get("RemoveForgeToken")!.payloadSchema
            )(input).pipe(
              Effect.mapError(() => new IntegrationActionFailed({ outcome: "invalid" }))
            )
            return yield* rpc.RemoveForgeToken(input)
          })
        )
      }
    },
    cleanup() {
      generation++
      started = false
      readers.clear()
      stopReading()
    }
  }
}
