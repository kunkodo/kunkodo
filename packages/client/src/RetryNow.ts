import { Duration, Effect, Schedule } from "effect"

/**
 * A way to cut short the wait between two attempts to connect, for a client
 * whose engineer asks to try again now rather than at the next backoff.
 *
 * The transport retries on a schedule (`retryPolicy` of Effect's RPC socket
 * protocol). `policy` is that schedule with each wait made interruptible:
 * `now()` ends the wait under way, and the next attempt starts at once. It
 * does nothing to an attempt under way, nor to a connection that is up.
 */
export class RetryNow {
  private readonly waiting = new Set<() => void>()

  /** Ends the wait under way, if any; says whether there was one. */
  now(): boolean {
    const woken = [...this.waiting]
    this.waiting.clear()
    for (const wake of woken) wake()
    return woken.length > 0
  }

  /** Until `now()`. */
  private readonly woken = Effect.callback<void>((resume) => {
    const wake = () => resume(Effect.void)
    this.waiting.add(wake)
    return Effect.sync(() => {
      this.waiting.delete(wake)
    })
  })

  /**
   * Effect's own backoff for the socket protocol (500 ms, growing by half,
   * at most 5 s), with each wait cut short by `now()`.
   */
  readonly policy = Schedule.min([Schedule.exponential(500, 1.5), Schedule.spaced(5000)]).pipe(
    Schedule.modifyDelay(({ duration }) =>
      // Woken, or the backoff's time is up: either way, the next attempt now.
      this.woken.pipe(
        Effect.timeoutOrElse({ duration, orElse: () => Effect.void }),
        Effect.as(Duration.zero)
      )
    )
  )
}
