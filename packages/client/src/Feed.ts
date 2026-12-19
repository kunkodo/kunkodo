import { createCollection, type CollectionConfig } from "@tanstack/db"
import { Clock, Effect, type ManagedRuntime, Schema, Stream } from "effect"
import { SessionNotFound, type StoreError } from "@kunkodo/protocol"
import type { RpcClientError } from "effect/rpc"
import { AgentManagerClient } from "./AgentManagerClient.ts"
import { notifySafely } from "./notifySafely.ts"

export type Runtime = ManagedRuntime.ManagedRuntime<AgentManagerClient, never>
export type Manager = typeof AgentManagerClient.Service

/** Also usable directly with React's useSyncExternalStore. */
export interface Store<T> {
  readonly getSnapshot: () => T
  readonly subscribe: (notify: () => void) => () => void
}

export function store<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  const view: Store<T> = {
    getSnapshot: () => value,
    subscribe: (notify) => {
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
      }
    }
  }
  return {
    view,
    set(next: T) {
      value = next
      for (const notify of listeners) notifySafely(notify)
    }
  }
}

export type FeedStatus = "connecting" | "live" | "retrying" | "failed" | "stopped" | "missing"

export class FeedDisconnected extends Schema.TaggedError<
  FeedDisconnected,
  { readonly brand: unique symbol }
>()("FeedDisconnected", {}) {}
export class CursorGap extends Schema.TaggedError<CursorGap, { readonly brand: unique symbol }>()(
  "CursorGap",
  {}
) {}
export class FeedUnavailable extends Schema.TaggedError<
  FeedUnavailable,
  { readonly brand: unique symbol }
>()("FeedUnavailable", {}) {}
type FeedError =
  | SessionNotFound
  | StoreError
  | RpcClientError.RpcClientError
  | CursorGap
  | FeedDisconnected

/** Complete on a change even if it happened just before subscription. */
export function waitFor<T>(view: Store<T>, matches: (value: T) => boolean) {
  return Effect.callback<T>((resume) => {
    const check = () => {
      const current = view.getSnapshot()
      if (matches(current)) {
        unsubscribe()
        resume(Effect.succeed(current))
      }
    }
    const unsubscribe = view.subscribe(check)
    check()
    return Effect.sync(unsubscribe)
  })
}

export interface Batch<Row, Position> {
  readonly rows: readonly Row[]
  readonly snapshot?: boolean
  readonly position: Position
  readonly ready: boolean
  readonly checkpoint?: unknown
  readonly synthetic?: boolean
  readonly savePosition?: boolean
}

type Options<Row extends object> = CollectionConfig<Row, string, never> & { schema?: never }
/** The host can wrap these options with persistedCollectionOptions. */
export type WrapCollection = <Row extends object>(options: Options<Row>) => Options<Row>

export class CommitFailed extends Schema.TaggedError<
  CommitFailed,
  { readonly brand: unique symbol }
>()("CommitFailed", {}) {}

interface FeedOptions<Row, Position> {
  runtime: Runtime
  wrap?: WrapCollection | undefined
  id: string
  getKey: (row: Row) => string
  initial: Position
  makeSource: (
    seed: unknown,
    rows: Iterable<Row>
  ) => (rpc: Manager, after: Position) => Stream.Stream<Batch<Row, Position>, FeedError>
  reconnect?: Store<number> | undefined
  retired?: () => boolean
  reloadOnCommitFailure?: boolean
}

const initialDelay = 250

/** One run owns its cursor and interrupt signal. A reconnect stays in the run. */
export function feed<Row extends object, Position>({
  runtime,
  wrap,
  id,
  getKey,
  initial,
  makeSource,
  reconnect,
  retired,
  reloadOnCommitFailure
}: FeedOptions<Row, Position>) {
  const state = store<{ readonly status: FeedStatus; readonly position: Position }>({
    status: "connecting",
    position: initial
  })
  let retryWithSnapshot: number | undefined
  const options: Options<Row> = {
    id,
    getKey,
    sync: {
      rowUpdateMode: "full",
      sync(params) {
        const controller = new AbortController()
        const { signal } = controller
        if (retired?.()) {
          params.fail(new FeedUnavailable())
          return
        }
        const metadata = params.metadata
        const persistence = metadata?.persistence
        let position = initial
        let ready = false
        let delay = retryWithSnapshot ?? initialDelay
        const freshSnapshot = retryWithSnapshot !== undefined
        retryWithSnapshot = undefined
        let attempt = reconnect?.getSnapshot()
        let syntheticReadyAt: bigint | undefined
        const disconnected = new FeedDisconnected()
        const publish = (status: FeedStatus) => state.set({ status, position })
        publish("connecting")

        const backOff = Effect.gen(function* () {
          if (reconnect) {
            const wake = yield* waitFor(reconnect, (epoch) => epoch !== attempt).pipe(
              Effect.timeoutOrElse({ duration: delay, orElse: () => Effect.void })
            )
            if (wake !== undefined) {
              delay = initialDelay
              return
            }
          } else yield* Effect.sleep(delay)
          delay = Math.min(delay * 2, 8000)
        })

        const apply = Effect.fnUntraced(function* (batch: Batch<Row, Position>) {
          if (signal.aborted) return
          if (batch.snapshot || batch.rows.length > 0 || batch.savePosition) {
            params.begin({ snapshot: batch.snapshot === true })
            persistence?.resumeSnapshot.expectCurrentCommit()
            let size = batch.snapshot ? 0 : params.collection.base.size
            for (const row of batch.rows) {
              const exists = !batch.snapshot && params.collection.base.has(getKey(row))
              if (!exists) size++
              params.write({ type: exists ? "update" : "insert", value: row })
            }
            // A persisted wrapper can save this together with these rows.
            // Token-only batches advance in memory and replay after a restart.
            metadata?.collection.set("kunkodo.position", batch.checkpoint ?? batch.position)
            metadata?.collection.set("kunkodo.size", size)
            const receipt = params.commit(signal)
            if (receipt !== true)
              yield* Effect.tryPromise({ try: () => receipt, catch: () => new CommitFailed() })
          }
          if (signal.aborted) return
          position = batch.position
          if (batch.ready) {
            if (batch.synthetic) syntheticReadyAt = yield* Clock.monotonicTimeNanos
            else delay = initialDelay
            if (!ready) params.markReady()
            else params.reportHealthy()
            ready = true
          }
          publish(batch.ready ? "live" : "connecting")
        })
        const follow = Effect.gen(function* () {
          const rpc = yield* AgentManagerClient
          // SQLite can start this adapter before its initial rows are visible.
          // Read the checkpoint only after the wrapper installs that baseline.
          // metadata.persistence is internal at the pinned TanStack version.
          // Re-check its resume protocol on every TanStack upgrade.
          if (persistence)
            yield* Effect.tryPromise({
              try: () => persistence.hydrateBaseline(),
              catch: () => new CommitFailed()
            })
          const evidence = persistence?.resumeSnapshot
          const trusted =
            !freshSnapshot &&
            (!evidence ||
              (evidence.getKeySetEvidence()?.status === "consistent" &&
                evidence.getSourceProgressCompatible?.() !== false)) &&
            metadata?.collection.get("kunkodo.size") === params.collection.base.size
          const open = makeSource(
            trusted ? metadata?.collection.get("kunkodo.position") : undefined,
            params.collection.base.values()
          )
          while (!signal.aborted) {
            attempt = reconnect?.getSnapshot()
            syntheticReadyAt = undefined
            const result = yield* Stream.runForEach(open(rpc, position), apply).pipe(Effect.result)
            if (signal.aborted) return
            // A rejected commit can leave the cache in an unknown state.
            // Don't retry it as a transport failure.
            if (result._tag === "Failure") {
              const error = result.failure
              if (error._tag === "SessionNotFound") {
                // A replacement database may no longer contain this session.
                // Retire its previous rows and checkpoint together.
                yield* apply({ rows: [], position: initial, snapshot: true, ready: false })
                return yield* error
              }
              if (error._tag === "CommitFailed") return yield* error
            }
            // An idle transcript can reach its sampled head without a data batch.
            // Only reset once it has stayed open for at least the initial delay.
            if (syntheticReadyAt !== undefined) {
              const elapsed = (yield* Clock.monotonicTimeNanos) - syntheticReadyAt
              if (elapsed >= BigInt(initialDelay) * 1_000_000n) delay = initialDelay
            }
            if (ready) params.reportError(disconnected)
            publish("retrying")
            yield* backOff
          }
        }).pipe(
          Effect.catchTag(
            "CommitFailed",
            Effect.fnUntraced(function* (error) {
              // Read afresh each time: the status can change while this waits.
              const crashed = () => params.collection.status === "crashed"
              if (!reloadOnCommitFailure || crashed()) return yield* error
              // Stop this sync run. Its rows and checkpoint may disagree.
              params.fail(error)
              publish("failed")
              yield* backOff
              if (signal.aborted || crashed()) return
              retryWithSnapshot = delay
              // Reload retires this run and starts a new one. That run reports
              // its own failure and decides whether to try again.
              void params.collection.reload().catch(() => {})
            })
          )
        )
        const running = runtime.runPromise(follow, { signal }).catch((error) => {
          if (signal.aborted) return
          publish(error instanceof SessionNotFound ? "missing" : "failed")
          params.fail(error)
        })
        return () => {
          controller.abort()
          state.set({ status: "stopped", position: initial })
          return running
        }
      }
    }
  }
  return {
    collection: createCollection<Row, string>(wrap ? wrap(options) : options),
    state: state.view
  }
}
