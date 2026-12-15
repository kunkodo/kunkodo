import { Config, Context, Duration, Effect, Layer } from "effect"

/**
 * How long the session manager waits for things. Only the first is a setting,
 * read from the environment:
 *
 * - `KUNKODO_AGENT_IDLE_TIMEOUT`: how long an agent process may sit with
 *   nothing to do before it is ended, such as `10 minutes` (the default). Its
 *   session stays open, and the next prompt starts the agent again.
 */
export class SessionSettings extends Context.Service<
  SessionSettings,
  {
    readonly idleTimeout: Duration.Duration
    /** For an agent process to start, and for it to take a prompt. */
    readonly startTimeout: Duration.Duration
    /**
     * For an agent to act on a cancel or a config change. An agent that has
     * not stopped its turn by then has its process ended.
     */
    readonly responseTimeout: Duration.Duration
    /**
     * For an agent process to end. Well above what a driver allows itself (8
     * seconds as a rule, 15 at most, for Claude), so it is only for a driver
     * that is stuck. The session then goes on without waiting for it.
     */
    readonly endTimeout: Duration.Duration
  }
>()("kunkodo/agent-manager/SessionSettings") {
  static readonly layer = Layer.effect(
    SessionSettings,
    Effect.gen(function* () {
      const idleTimeout = yield* Config.Duration("KUNKODO_AGENT_IDLE_TIMEOUT").pipe(
        Config.withDefault(Duration.minutes(10))
      )
      return SessionSettings.of({
        idleTimeout,
        startTimeout: Duration.minutes(1),
        responseTimeout: Duration.seconds(10),
        endTimeout: Duration.seconds(20)
      })
    })
  )
}
