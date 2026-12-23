import { ForgeTokenInput, ForgeTokenRejected, IntegrationKey, StoreError } from "@kunkodo/protocol"
import { Effect, type ManagedRuntime, Schema } from "effect"
import { store, type Store } from "./Feed.ts"

export type IntegrationAction = IntegrationKey & { readonly type: "set-token" | "remove-token" }
const problems = Schema.Literals([
  "refused",
  "unreachable",
  "unexpected",
  "rate_limited",
  "cloud_id_needed",
  "cloud_id_unverified",
  "other_provider"
])

/** A service's last listing, and how reading it goes. */
export interface ListingState<Listing> {
  readonly snapshot?: Listing
  readonly status: "idle" | "loading" | "ready" | "failed"
}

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

interface Options<R, Listing, Saved> {
  readonly runtime: ManagedRuntime.ManagedRuntime<R, never>
  readonly reconnect?: Store<number> | undefined
  readonly list: Effect.Effect<Listing, unknown, R>
  readonly set: (input: ForgeTokenInput) => Effect.Effect<Saved, unknown, R>
  readonly remove: (key: IntegrationKey) => Effect.Effect<unknown, unknown, R>
}

// Validate before sending, and discard the encoded value and any issue that
// includes the secret.
const valid = (encoded: Effect.Effect<unknown, Schema.SchemaError>) =>
  encoded.pipe(Effect.mapError(() => new IntegrationActionFailed({ outcome: "invalid" })))

/**
 * One service's tokens, one per host: the Coordinator's to read with, or this
 * Agent Manager's to write with. The two never meet. A token is in the call that
 * sends it and nowhere else here, and is sent once.
 */
export function hostTokensClient<R, Listing, Saved>({
  runtime,
  reconnect,
  list,
  set,
  remove
}: Options<R, Listing, Saved>) {
  const state = store<ListingState<Listing>>({ status: "idle" })
  const pending = store<readonly IntegrationAction[]>([])
  const writes = new Map<string, IntegrationAction>()
  const readers = new Set<object>()
  let started = false
  let generation = 0
  let unwatch: (() => void) | undefined
  let currentRead: AbortController | undefined
  let retryWait: AbortController | undefined

  const read = (signal?: AbortSignal) =>
    runtime.runPromise(list.pipe(Effect.timeout("10 seconds")), { signal })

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
    const current = new AbortController()
    currentRead = current
    state.set({ ...state.view.getSnapshot(), status: "loading" })
    void read(current.signal).then(
      (snapshot) => {
        if (currentRead !== current) return
        currentRead = undefined
        state.set({ snapshot, status: "ready" })
      },
      () => {
        if (currentRead !== current) return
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

  async function change<A>(
    { provider, host }: IntegrationKey,
    type: IntegrationAction["type"],
    send: Effect.Effect<A, unknown, R>
  ) {
    if (writes.has(host)) throw new IntegrationActionFailed({ outcome: "busy" })
    const submittedIn = generation
    writes.set(host, { provider, host, type })
    cancelRead()
    pending.set([...writes.values()])
    try {
      return await runtime.runPromise(send.pipe(Effect.timeout("15 seconds")))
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
    state: state.view,
    pending: pending.view,
    read,
    start() {
      started = true
      watchReconnect()
      if (currentRead === undefined) refresh()
    },
    /** Refresh the list on open, sharing a read already under way. */
    open() {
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
    refresh: () => refresh(),
    set({ provider, host, token, email, cloudId }: ForgeTokenInput) {
      const input = {
        provider,
        host,
        token,
        ...(email === undefined ? {} : { email }),
        ...(cloudId === undefined ? {} : { cloudId })
      }
      return change(
        input,
        "set-token",
        Effect.andThen(valid(Schema.encodeEffect(ForgeTokenInput)(input)), set(input))
      )
    },
    remove({ provider, host }: IntegrationKey) {
      const input = { provider, host }
      return change(
        input,
        "remove-token",
        Effect.andThen(valid(Schema.encodeEffect(IntegrationKey)(input)), remove(input))
      )
    },
    cleanup() {
      generation++
      started = false
      readers.clear()
      stopReading()
    }
  }
}
