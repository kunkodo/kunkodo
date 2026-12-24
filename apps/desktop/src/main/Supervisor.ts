import type { Store } from "@kunkodo/client"
import type { AgentManagerStatus } from "@kunkodo/ui"
import { Clock, Context, Effect, Layer, type Redacted, Schema, Semaphore } from "effect"
import { AgentManagerProbe } from "./AgentManagerProbe.ts"
import { AgentManagerProcess, type Started } from "./AgentManagerProcess.ts"
import { DesktopConfig, portSetting, serviceName } from "./DesktopConfig.ts"
import { TokenFile } from "./TokenFile.ts"
import { isOlder } from "./Versions.ts"

/** Why the page cannot have the token: what the engineer has to know or do. */
export class AgentManagerUnavailable extends Schema.TaggedError<
  AgentManagerUnavailable,
  { readonly brand: unique symbol }
>()("AgentManagerUnavailable", { problem: Schema.String }) {
  override get message() {
    return this.problem
  }
}

/** How often a starting or stopping Agent Manager is looked at. */
export const pollInterval = 100
/** How long one has to start answering, or to stop. */
export const waitLimit = 30_000
/** How many times one that exits as it starts is started. */
export const startAttempts = 5
/** How long to wait before starting one again. */
export const restartDelay = 1_000

/**
 * Finds, starts, restarts and stops a local service, for the main process
 * (client decisions 0002 and 0008). One thing at a time: each step takes the
 * one permit, so the page's request for the token waits for a start or a
 * restart to end, and never connects to a service that was not
 * checked.
 *
 * - `token` makes sure that a service of this app's version or newer
 *   answers, and returns the token that it proved. Nothing answers: it starts
 *   the one that the app brings. An older one answers: it asks it to stop
 *   (`Shutdown`), waits until its port is silent, and starts its own. The
 *   page asks before each connection, so a service that went away is
 *   started again, unless the engineer stopped it.
 * - A missing, malformed or exposed token file, with nothing answering, is
 *   what a start puts right: the service makes a new token. With
 *   something answering, the app cannot stop it (it has no token to prove),
 *   so it says what to do.
 * - `stop` and `start` are the menu's. This menu controls only the Agent Manager, which stays stopped
 *   until `start`.
 */
export class Supervisor extends Context.Service<
  Supervisor,
  {
    readonly token: Effect.Effect<Redacted.Redacted<string>, AgentManagerUnavailable>
    readonly stop: Effect.Effect<void>
    readonly start: Effect.Effect<void>
    readonly status: Store<AgentManagerStatus>
  }
>()("kunkodo/desktop/Supervisor") {
  static readonly layer = Layer.effect(
    Supervisor,
    Effect.gen(function* () {
      const config = yield* DesktopConfig
      const probe = yield* AgentManagerProbe
      const process = yield* AgentManagerProcess
      const tokens = yield* TokenFile
      const permit = yield* Semaphore.make(1)

      let current: AgentManagerStatus = { state: "checking" }
      const listeners = new Set<() => void>()
      const set = (next: AgentManagerStatus) =>
        Effect.sync(() => {
          current = next
          for (const notify of listeners) {
            try {
              notify()
            } catch {
              // A listener's failure is its own.
            }
          }
        })
      const status: Store<AgentManagerStatus> = {
        getSnapshot: () => current,
        subscribe: (notify) => {
          listeners.add(notify)
          return () => {
            listeners.delete(notify)
          }
        }
      }
      let stopped = false

      const fail = (problem: string) =>
        set({ state: "failed", problem }).pipe(
          Effect.andThen(Effect.fail(new AgentManagerUnavailable({ problem })))
        )
      const name = serviceName(config.service)
      const one =
        config.service === "agent-manager" ? "an Agent Manager" : "a Workstream Coordinator"
      const where = `127.0.0.1:${config.port}`
      const logged = `Its log is at ${config.logFile}.`

      /** Waits until `done` gives a value, for as long as `waitLimit`. */
      const poll = <A, E>(attempt: Effect.Effect<A | undefined, E>, problem: string) =>
        Effect.gen(function* () {
          // A clock that only moves forward: a correction of the wall clock
          // must not make this wait longer, or give up early.
          const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(waitLimit) * 1_000_000n
          while ((yield* Clock.monotonicTimeNanos) < deadline) {
            yield* Effect.sleep(pollInterval)
            const done = yield* attempt
            if (done !== undefined) return done
          }
          return yield* fail(problem)
        })

      /** The token, once what answers has proved it, with its version. */
      const look = Effect.gen(function* () {
        const token = yield* Effect.option(tokens.read)
        if (token._tag === "None") return undefined
        const answer = yield* probe.check(token.value)
        return answer._tag === "Proven"
          ? { token: token.value, version: answer.version }
          : undefined
      })

      /**
       * Until an Agent Manager proves the token, which it may have just made,
       * or the one that this app started has exited.
       */
      const untilProven = (
        started: Started | undefined,
        problem = `The ${name} did not answer at ${where} within ${waitLimit / 1000} seconds. ${logged}`
      ) =>
        poll(
          Effect.gen(function* () {
            if (started?.exited() === true) return "exited" as const
            return yield* look
          }),
          problem
        )

      /** Waits for an Agent Manager that this app did not start, and uses it if it proves the token. */
      const awaitOther = (problem: string) =>
        Effect.gen(function* () {
          const found = yield* untilProven(undefined, problem)
          // Not one that this app started, so it cannot have exited.
          if (found === "exited") return yield* fail(problem)
          return yield* accept(found, false)
        })

      /**
       * Until nothing takes a connection at the port. One that is slow to
       * answer is still there.
       */
      const untilSilent = (problem: string) =>
        poll(
          Effect.map(probe.answers, (answers) => (answers ? undefined : true)),
          problem
        )

      /**
       * Starts the Agent Manager that this app brings, and waits until it
       * proves the token. One that exits as it starts is started again, a few
       * times: the one before it closes its port before it has ended its
       * agents and let go of the data directory's lock, and a start meanwhile
       * fails on the lock (agent-manager-core 0012).
       */
      const launch = Effect.gen(function* () {
        yield* set({ state: "starting" })
        for (let attempt = 1; ; attempt++) {
          const started = yield* process.start.pipe(
            Effect.catchTags({
              CannotStartAgentManager: (error) => fail(error.message),
              DataDirectoryNotOurs: (error) => fail(error.message),
              PrivateFileNotOurs: (error) => fail(error.message)
            })
          )
          const found = yield* untilProven(started)
          if (found !== "exited") return found
          if (attempt === startAttempts) {
            return yield* fail(
              `The ${name} stopped as it started, ${startAttempts} times. ${logged}`
            )
          }
          yield* Effect.logInfo(
            `The ${name} stopped as it started: the one before it may still hold the data directory. It is started again.`
          )
          yield* Effect.sleep(restartDelay)
        }
      })

      /**
       * What the app does with an Agent Manager that proved the token: uses
       * it, unless it is older than its own (client decision 0008), whenever
       * it was found. One that answers after this app started its own, and is
       * older, is not the one it started: it is not stopped again.
       */
      const accept = Effect.fn("Supervisor.accept")(function* (
        found: { readonly token: Redacted.Redacted<string>; readonly version: string },
        launched: boolean
      ): Effect.fn.Return<Redacted.Redacted<string>, AgentManagerUnavailable> {
        if (isOlder(found.version, config.bundledVersion)) {
          if (launched) {
            return yield* fail(
              `${one[0]?.toUpperCase()}${one.slice(1)} of version ${found.version} answers at ${where} in place of this app's, version ${config.bundledVersion}. Stop it, and open the app again.`
            )
          }
          return yield* restart(found.token, found.version)
        }
        yield* set({ state: "running", version: found.version })
        return found.token
      })

      const launchAndAccept = Effect.flatMap(launch, (found) => accept(found, true))

      const restart = Effect.fn("Supervisor.restart")(function* (
        token: Redacted.Redacted<string>,
        from: string
      ): Effect.fn.Return<Redacted.Redacted<string>, AgentManagerUnavailable> {
        yield* Effect.logInfo(
          `The ${name} at ${where} is version ${from}, older than ${config.bundledVersion}. It is replaced.`
        )
        yield* set({ state: "restarting", from })
        yield* probe.shutdown(token)
        yield* untilSilent(
          `The ${name} at ${where} (version ${from}) did not stop when asked, so this app cannot start its own, version ${config.bundledVersion}. Stop it, and open the app again.`
        )
        return yield* launchAndAccept
      })

      const ensure = Effect.gen(function* () {
        // The status already says so.
        if (stopped) {
          return yield* new AgentManagerUnavailable({
            problem: `The ${name} is stopped. Choose Start ${name} in the menu to start it.`
          })
        }
        if (current.state !== "running") yield* set({ state: "checking" })
        const read = yield* Effect.result(tokens.read)
        if (read._tag === "Failure") {
          const error = read.failure
          if (error._tag === "DataDirectoryNotOurs") return yield* fail(error.message)
          if (error.problem === "unreadable" || error.problem === "unwritable") {
            return yield* fail(error.message)
          }
          // A start makes a new token, unless an Agent Manager already runs.
          if (yield* probe.answers) {
            return yield* fail(
              `Something answers at ${where}, but the client token at ${error.path} is ${error.problem}, so this app cannot connect to it or stop it. If it is ${one}, stop it: the next start makes a new token.`
            )
          }
          return yield* launchAndAccept
        }
        const token = read.success
        const answer = yield* probe.check(token)
        switch (answer._tag) {
          case "Proven":
            return yield* accept({ token, version: answer.version }, false)
          case "Unreachable":
            // Only a refused connection means that nobody is there: a start
            // beside one that is slow or stopped fails on the port.
            if (yield* probe.answers) {
              return yield* awaitOther(
                `Something takes connections at ${where} but does not answer them in time: ${one} that hangs, or another program. Stop it, or set ${portSetting(config.service)}.`
              )
            }
            return yield* launchAndAccept
          case "Refused":
            // Still starting, as after a crash, or too busy to answer in time.
            if (answer.step === "starting" || answer.step === "health") {
              return yield* awaitOther(
                `The ${name} at ${where} did not get ready within ${waitLimit / 1000} seconds.`
              )
            }
            return yield* fail(
              `Something at ${where} did not prove the client token of ${config.serviceDir}: another program, or ${one} of another data directory. Stop it, or set ${portSetting(config.service)}.`
            )
        }
      })

      const stop = Effect.gen(function* () {
        stopped = true
        yield* set({ state: "stopping" })
        const token = yield* Effect.option(tokens.read)
        if (token._tag === "Some" && (yield* probe.check(token.value))._tag === "Proven") {
          yield* probe.shutdown(token.value)
        }
        yield* untilSilent(
          `Something still answers at ${where}. It may be ${one} that this app cannot stop: stop it yourself.`
        )
        yield* set({ state: "stopped" })
      }).pipe(
        // It says what went wrong in the status.
        Effect.catchTag("AgentManagerUnavailable", () => Effect.void),
        permit.withPermit,
        Effect.withSpan("Supervisor.stop")
      )

      // In one permit with the start, so that a Stop queued behind it comes after.
      const start = Effect.sync(() => {
        stopped = false
      }).pipe(
        Effect.andThen(ensure),
        permit.withPermit,
        // It says what went wrong in the status.
        Effect.catchTag("AgentManagerUnavailable", () => Effect.void),
        Effect.withSpan("Supervisor.start")
      )

      return Supervisor.of({
        token: ensure.pipe(permit.withPermit, Effect.withSpan("Supervisor.token")),
        stop,
        start,
        status
      })
    })
  )
}

/**
 * The Coordinator has its own supervisor and permit, separate from the Agent
 * Manager. It has no Stop: only the page's Start, which finds or starts it
 * again after it failed (workstream-coordinator-core 0020, 0027).
 */
export class CoordinatorSupervisor extends Context.Service<
  CoordinatorSupervisor,
  Pick<typeof Supervisor.Service, "token" | "status" | "start" | "stop">
>()("kunkodo/desktop/CoordinatorSupervisor") {
  static readonly layer = Layer.effect(
    CoordinatorSupervisor,
    Effect.map(Supervisor, ({ token, status, start, stop }) =>
      CoordinatorSupervisor.of({ token, status, start, stop })
    )
  )
}
