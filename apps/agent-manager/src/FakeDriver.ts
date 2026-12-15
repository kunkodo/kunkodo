import { AgentError, type AgentKind, type SessionConfig } from "@kunkodo/protocol"
import { type Cause, Context, Effect, Layer, Queue, Stream } from "effect"
import type { AgentDriver, DriverEvent, DriverTurn, OpenError, OpenOptions } from "./AgentDriver.ts"

export interface FakeSession {
  readonly options: OpenOptions
  readonly turns: ReadonlyArray<DriverTurn>
  readonly nextTurn: Effect.Effect<DriverTurn>
  readonly config: SessionConfig
  readonly closed: boolean
  readonly interrupts: number
  readonly emit: (event: DriverEvent) => void
  readonly exit: Effect.Effect<void>
}

interface Controls {
  readonly sessions: ReadonlyArray<FakeSession>
  readonly nextSession: Effect.Effect<FakeSession>
  failOpen?: OpenError
  failStartTurn?: AgentError
}

// Each layer gets independent controls. Set a failure to fail the next call
// once. Tests can await a turn without polling or advancing the clock.
export class FakeDriver extends Context.Service<FakeDriver, AgentDriver & Controls>()(
  "kunkodo/agent-manager/FakeDriver"
) {
  static readonly layerTest = (kind: AgentKind = "claude") =>
    Layer.effect(
      FakeDriver,
      Effect.gen(function* () {
        const sessions: FakeSession[] = []
        const opened = yield* Queue.unbounded<FakeSession>()
        const driver: AgentDriver & Controls = FakeDriver.of({
          kind,
          sessions,
          nextSession: Queue.take(opened),
          defaultConfig: { mode: "default" },
          validateConfig: () => Effect.undefined,
          status: Effect.succeed({
            found: true,
            path: "/fake/" + kind,
            version: "1",
            requiredVersion: "1",
            loggedIn: true
          }),
          open: Effect.fn("FakeDriver.open")(function* (options: OpenOptions) {
            if (driver.failOpen) {
              const error = driver.failOpen
              delete driver.failOpen
              return yield* error
            }
            const queue = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
            const started = yield* Queue.unbounded<DriverTurn>()
            const turns: DriverTurn[] = []
            let running = false
            const failure = new AgentError({ agent: kind, message: "Fake process exited" })
            const session = {
              options,
              turns,
              nextTurn: Queue.take(started),
              config: options.config,
              closed: false,
              interrupts: 0,
              emit(event: DriverEvent) {
                if (event.type === "turn_ended") running = false
                Queue.offerUnsafe(queue, event)
              },
              exit: Effect.gen(function* () {
                session.closed = true
                yield* Queue.fail(queue, failure)
              })
            }
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                sessions.push(session)
                Queue.offerUnsafe(opened, session)
              }),
              () =>
                Effect.sync(() => {
                  session.closed = true
                  Queue.endUnsafe(queue)
                })
            )
            return {
              events: Stream.fromQueue(queue),
              startTurn: Effect.fn("FakeDriver.startTurn")(function* (turn: DriverTurn) {
                if (session.closed) return yield* failure
                if (driver.failStartTurn) {
                  const error = driver.failStartTurn
                  delete driver.failStartTurn
                  return yield* error
                }
                running = true
                turns.push(turn)
                Queue.offerUnsafe(started, turn)
              }),
              interrupt: Effect.sync(() => {
                if (running && !session.closed) {
                  session.interrupts++
                  session.emit({ type: "turn_ended", stopReason: "cancelled" })
                }
              }),
              setConfig: (config: SessionConfig) =>
                Effect.sync(() => {
                  session.config = config
                })
            }
          })
        })
        return driver
      })
    )
  static readonly layer = FakeDriver.layerTest()
}
