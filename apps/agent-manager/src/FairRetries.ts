import { Cause, Clock, Effect, type Latch, Result } from "effect"

// How the Agent Manager's background workers (evidence, the checker) serve
// many sessions (evidence-pointers-jira 0009, 0010): one item at a time, in
// order within a session, and a session whose work keeps failing waits for
// its own retry while the others go on.

/** The first wait after a failure; it doubles with each failure, up to `maxDelay`. */
const firstDelay = 1000
const maxDelay = 30_000

export interface Failures<K> {
  readonly get: (key: K) => { readonly count: number; readonly at: number } | undefined
}

/**
 * The item to try now among `items`, each a session's first, in the order of
 * their oldest work: those of sessions with no failure first, then those whose
 * retry is due, earliest retry first, ties in the given order. Otherwise when
 * the earliest retry is due, if any is.
 */
export const nextToTry = <T, K>(
  items: ReadonlyArray<T>,
  keyOf: (item: T) => K,
  failures: Failures<K>,
  now: number
): { readonly item?: T; readonly wakeAt?: number } => {
  let chosen: { item: T; at: number } | undefined
  let wakeAt: number | undefined
  for (const item of items) {
    const at = failures.get(keyOf(item))?.at ?? Number.NEGATIVE_INFINITY
    if (at > now) wakeAt = Math.min(wakeAt ?? at, at)
    else if (chosen === undefined || at < chosen.at) chosen = { item, at }
  }
  return chosen === undefined ? (wakeAt === undefined ? {} : { wakeAt }) : { item: chosen.item }
}

/** The wait after a session's `count`th failure in a row. */
export const retryDelay = (count: number) =>
  Math.min(firstDelay * 2 ** Math.max(count - 1, 0), maxDelay)

/**
 * Serves `due` until interrupted: each session's first item, as `nextToTry`
 * chooses. A failure of `run` makes its session wait `retryDelay` from when
 * it failed, counted until that session succeeds. `changed` wakes it.
 */
export const serveFairly = <T, K, E, R>(options: {
  readonly name: string
  readonly due: Effect.Effect<ReadonlyArray<T>, unknown>
  readonly keyOf: (item: T) => K
  readonly run: (item: T) => Effect.Effect<void, E, R>
  readonly changed: Latch.Latch
}): Effect.Effect<never, never, R> =>
  Effect.gen(function* () {
    const failures = new Map<K, { count: number; at: number }>()
    while (true) {
      yield* options.changed.close
      const read = yield* Effect.result(options.due)
      if (Result.isFailure(read)) {
        // The Agent Manager's own store: no session's work before another's.
        yield* Effect.logWarning(`The ${options.name} could not read its work`, read.failure)
        yield* Effect.sleep(firstDelay)
        continue
      }
      const keys = new Set(read.success.map(options.keyOf))
      for (const key of failures.keys()) if (!keys.has(key)) failures.delete(key)
      const now = yield* Clock.currentTimeMillis
      const { item, wakeAt } = nextToTry(read.success, options.keyOf, failures, now)
      if (item !== undefined) {
        const key = options.keyOf(item)
        const done = yield* Effect.exit(options.run(item))
        if (done._tag === "Success") failures.delete(key)
        else if (Cause.hasInterruptsOnly(done.cause)) return yield* Effect.interrupt
        else {
          const count = (failures.get(key)?.count ?? 0) + 1
          const delay = retryDelay(count)
          failures.set(key, { count, at: (yield* Clock.currentTimeMillis) + delay })
          yield* Effect.logWarning(`The ${options.name} will retry in ${delay} ms`, done.cause)
        }
        continue
      }
      yield* wakeAt === undefined
        ? options.changed.await
        : Effect.raceFirst(options.changed.await, Effect.sleep(wakeAt - now))
    }
  })
