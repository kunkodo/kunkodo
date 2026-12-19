import {
  AgentError,
  type AgentKind,
  type AgentModel,
  type AgentStatus,
  type InvalidConfigOption,
  type SessionConfig,
  type SessionId
} from "@kunkodo/protocol"
import { type Cause, Context, Effect, Layer, Queue, Stream } from "effect"
import type {
  AgentDriver,
  DriverEvent,
  DriverTurn,
  OpenError,
  OpenOptions
} from "../AgentDriver.ts"

export interface FakeSession {
  readonly options: OpenOptions
  readonly turns: ReadonlyArray<DriverTurn>
  readonly nextTurn: Effect.Effect<DriverTurn>
  readonly config: SessionConfig
  readonly closed: boolean
  readonly interrupts: number
  /** Every config it was given. */
  readonly given: ReadonlyArray<SessionConfig>
  readonly emit: (event: DriverEvent) => void
  readonly exit: Effect.Effect<void>
}

interface Controls {
  readonly sessions: ReadonlyArray<FakeSession>
  readonly nextSession: Effect.Effect<FakeSession>
  /** Each call to `open`, as it starts, including those that fail. */
  readonly nextOpen: Effect.Effect<OpenOptions>
  /** Every call to `open` so far. */
  readonly opens: ReadonlyArray<OpenOptions>
  /** Whether a process was ever opened on a folder where another still ran. */
  readonly overlapped: boolean
  /** The sessions whose leftovers were ended, each with the opens before it. */
  readonly leftovers: ReadonlyArray<{ readonly sessionId: SessionId; readonly opens: number }>
  /** What a status check finds: as it is when the check starts. */
  agentStatus: AgentStatus
  /** How often its status was checked. */
  readonly statusChecks: number
  failStatus?: AgentError
  holdStatus?: Effect.Effect<void>
  /** What the agent lists, each time it is asked. */
  models: ReadonlyArray<AgentModel>
  /** How often it was asked for its models. */
  readonly modelLists: number
  failListModels?: AgentError
  holdListModels?: Effect.Effect<void>
  failOpen?: OpenError
  failStartTurn?: AgentError
  failEndLeftovers?: AgentError
  failValidateConfig?: InvalidConfigOption
  failSetConfig?: InvalidConfigOption | AgentError
  /** Every process exits as soon as it has started. */
  exitOnOpen: boolean
  /** The agent takes the interrupt and goes on with its turn. */
  ignoreInterrupt: boolean
  holdEndLeftovers?: Effect.Effect<void>
  holdOpen?: Effect.Effect<void>
  holdStartTurn?: Effect.Effect<void>
  /** Keeps `interrupt` from returning, after the agent has stopped. */
  holdInterrupt?: Effect.Effect<void>
  holdSetConfig?: Effect.Effect<void>
  /** What becomes of a config the agent is given. It takes it as it is by default. */
  takeConfig?: (config: SessionConfig) => SessionConfig
  holdClose?: Effect.Effect<void>
}

// Each layer gets independent controls. Set a failure to fail the next call
// once. A hold makes every call wait for its effect, as a slow or stuck agent
// would. Tests can await a turn without polling or advancing the clock.
export class FakeDriver extends Context.Service<FakeDriver, AgentDriver & Controls>()(
  "kunkodo/agent-manager/FakeDriver"
) {
  static readonly layerTest = (kind: AgentKind = "claude") =>
    Layer.effect(
      FakeDriver,
      Effect.gen(function* () {
        const sessions: FakeSession[] = []
        const opened = yield* Queue.unbounded<FakeSession>()
        const opening = yield* Queue.unbounded<OpenOptions>()
        const opens: OpenOptions[] = []
        const leftovers: Array<{ readonly sessionId: SessionId; readonly opens: number }> = []
        let overlapped = false
        let modelLists = 0
        let statusChecks = 0
        const driver: AgentDriver & Controls = FakeDriver.of({
          kind,
          sessions,
          nextSession: Queue.take(opened),
          nextOpen: Queue.take(opening),
          opens,
          leftovers,
          get overlapped() {
            return overlapped
          },
          exitOnOpen: false,
          ignoreInterrupt: false,
          agentStatus: {
            found: true,
            path: "/fake/" + kind,
            version: "1.0.0",
            requiredVersion: "1.0.0",
            loggedIn: true
          },
          defaultConfig: { mode: "default" },
          checkerMode: "read",
          modes: [
            { id: "default", name: "Ask", loosens: false },
            { id: "read", name: "Read, never ask", loosens: false },
            { id: "plan", name: "Plan", loosens: false },
            { id: "auto", name: "Auto", description: "A reviewer decides.", loosens: true }
          ],
          models: [{ id: "fake-large", name: "Large", isDefault: true }],
          fallbackModels: [{ id: "fake", name: "Fake" }],
          get modelLists() {
            return modelLists
          },
          get statusChecks() {
            return statusChecks
          },
          listModels: Effect.gen(function* () {
            modelLists++
            if (driver.holdListModels) yield* driver.holdListModels
            if (driver.failListModels) {
              const error = driver.failListModels
              delete driver.failListModels
              return yield* error
            }
            return driver.models
          }),
          validateConfig: () =>
            Effect.suspend(() => {
              const error = driver.failValidateConfig
              delete driver.failValidateConfig
              return error === undefined ? Effect.void : Effect.fail(error)
            }),
          status: Effect.gen(function* () {
            statusChecks++
            const found = driver.agentStatus
            if (driver.holdStatus) yield* driver.holdStatus
            if (driver.failStatus) {
              const error = driver.failStatus
              delete driver.failStatus
              return yield* error
            }
            return found
          }),
          endLeftovers: Effect.fn("FakeDriver.endLeftovers")(function* (sessionId: SessionId) {
            leftovers.push({ sessionId, opens: opens.length })
            if (driver.holdEndLeftovers) yield* driver.holdEndLeftovers
            if (driver.failEndLeftovers) {
              const error = driver.failEndLeftovers
              delete driver.failEndLeftovers
              return yield* error
            }
          }),
          open: Effect.fn("FakeDriver.open")(function* (options: OpenOptions) {
            opens.push(options)
            Queue.offerUnsafe(opening, options)
            if (driver.holdOpen) yield* driver.holdOpen
            if (driver.failOpen) {
              const error = driver.failOpen
              delete driver.failOpen
              return yield* error
            }
            const queue = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
            const started = yield* Queue.unbounded<DriverTurn>()
            const turns: DriverTurn[] = []
            const given: SessionConfig[] = []
            let running = false
            let retired = false
            const failure = new AgentError({ agent: kind, message: "Fake process exited" })
            const session = {
              options,
              turns,
              nextTurn: Queue.take(started),
              config: options.config,
              given,
              closed: false,
              interrupts: 0,
              emit(event: DriverEvent) {
                if (event.type === "turn_ended") running = false
                if (event.type === "retired") retired = true
                Queue.offerUnsafe(queue, event)
              },
              exit: Effect.gen(function* () {
                session.closed = true
                yield* Queue.fail(queue, failure)
              })
            }
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                overlapped ||= sessions.some(
                  (other) => !other.closed && other.options.cwd === options.cwd
                )
                sessions.push(session)
                Queue.offerUnsafe(opened, session)
              }),
              () =>
                Effect.gen(function* () {
                  if (driver.holdClose) yield* driver.holdClose
                  session.closed = true
                  Queue.endUnsafe(queue)
                })
            )
            if (driver.exitOnOpen) yield* session.exit
            return {
              events: Stream.fromQueue(queue),
              startTurn: Effect.fn("FakeDriver.startTurn")(function* (turn: DriverTurn) {
                if (session.closed) return yield* failure
                if (retired) {
                  return yield* new AgentError({ agent: kind, message: "The process is retired" })
                }
                if (driver.failStartTurn) {
                  const error = driver.failStartTurn
                  delete driver.failStartTurn
                  return yield* error
                }
                running = true
                turns.push(turn)
                Queue.offerUnsafe(started, turn)
                if (driver.holdStartTurn) yield* driver.holdStartTurn
              }),
              interrupt: Effect.gen(function* () {
                if (!running || session.closed) return
                session.interrupts++
                if (driver.ignoreInterrupt) return
                session.emit({ type: "turn_ended", stopReason: "cancelled" })
                if (driver.holdInterrupt) yield* driver.holdInterrupt
              }),
              setConfig: Effect.fn("FakeDriver.setConfig")(function* (config: SessionConfig) {
                given.push(config)
                if (driver.holdSetConfig) yield* driver.holdSetConfig
                if (session.closed) return yield* failure
                if (driver.failSetConfig) {
                  const error = driver.failSetConfig
                  delete driver.failSetConfig
                  return yield* error
                }
                session.config = driver.takeConfig?.(config) ?? config
                return session.config
              })
            }
          })
        })
        return driver
      })
    )
  static readonly layer = FakeDriver.layerTest()
}
