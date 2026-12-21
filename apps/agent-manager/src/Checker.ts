import {
  type AgentError,
  CheckerAgentChanged,
  type CheckerSettings,
  type CheckerSettingsChange,
  type EntryId,
  type InvalidConfigOption,
  maxListLength,
  type Session,
  type SessionId,
  type SessionUpdateEnvelope,
  type StoreError
} from "@kunkodo/protocol"
import { Cause, Clock, Context, Effect, FiberMap, Layer, Option, Result, Stream } from "effect"
import { AgentDrivers } from "./AgentDrivers.ts"
import { type CheckedInterval, CheckerStore, type Snapshot, turnPoint } from "./CheckerStore.ts"
import {
  type CheckerDiff,
  checkerPrompt,
  decisionIdsOf,
  maxDiffLength,
  ToolCalls
} from "./CheckerPrompt.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { SessionManager } from "./SessionManager.ts"
import { SessionStore } from "./SessionStore.ts"
import { Snapshots } from "./Snapshots.ts"
import { judgeTouches, longestUnjudged } from "./StaleOverlap.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { UpdateLog } from "./UpdateLog.ts"

// The checker reads evidence from an agent session through a turn that wrote decisions (0025).

/** How many updates of a log are read at a time, for the tool calls. */
const pageSize = 1000

/**
 * What ends a checker: its turn's end, or the notice that its agent could not
 * start (`SessionActors`), as for a Codex checker that cannot be kept
 * read-only (decision-review 0012). Its prompt would wait for ever.
 */
const isDone = ({ update }: SessionUpdateEnvelope) =>
  (update.sessionUpdate === "state_update" &&
    update.state === "idle" &&
    update.stopReason !== undefined) ||
  (update.sessionUpdate === "notice" &&
    update.severity === "error" &&
    update.title.endsWith(" could not start")) ||
  (update.sessionUpdate === "session_info_update" && update.closedAt !== undefined)

const unavailable = (reason: string): CheckerDiff => ({ type: "unavailable", reason })

const titleOf = (session: Session) => {
  const of = session.title === undefined ? "a session" : `"${session.title}"`
  // A title is at most 200 code units, and cutting one can split a character.
  return `Check of ${of}`.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "")
}

export class Checker extends Context.Service<
  Checker,
  {
    readonly settings: Effect.Effect<CheckerSettings, StoreError>
    /**
     * Changes the settings. An agent without a driver, or a model that the
     * chosen agent refuses, is refused.
     */
    setSettings(
      change: CheckerSettingsChange
    ): Effect.Effect<
      CheckerSettings,
      AgentError | CheckerAgentChanged | InvalidConfigOption | StoreError
    >
  }
>()("kunkodo/agent-manager/Checker") {
  static readonly layer = Layer.effect(
    Checker,
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const feed = yield* UpdateFeed
      const snapshots = yield* Snapshots
      const coordinator = yield* CoordinatorConnection
      const manager = yield* SessionManager
      const drivers = yield* AgentDrivers
      const watching = yield* FiberMap.make<SessionId, void, never>()

      const setSettings = Effect.fn("Checker.setSettings")(function* (
        change: CheckerSettingsChange
      ) {
        const current = yield* store.settings
        // Said before the model is checked against another agent; the store
        // checks it again, atomically, as it writes.
        if (
          change.expectedAgent !== undefined &&
          change.agent === undefined &&
          current.agent !== change.expectedAgent
        )
          return yield* new CheckerAgentChanged(
            current.agent === undefined ? {} : { agent: current.agent }
          )
        const agent = change.agent === undefined ? current.agent : (change.agent ?? undefined)
        const model = change.model === undefined ? current.model : (change.model ?? undefined)
        if (agent !== undefined) {
          const driver = yield* drivers.get(agent)
          if (model !== undefined) yield* driver.validateConfig({ ...driver.defaultConfig, model })
        }
        return yield* store.setSettings(change)
      })

      /** Tells the engineer in a session's transcript. Never fails. */
      const notice = (sessionId: SessionId, title: string, description: string) =>
        log
          .append(sessionId, { sessionUpdate: "notice", severity: "error", title, description })
          .pipe(Effect.andThen(feed.wake(sessionId)), Effect.ignore({ log: true }))

      /**
       * The tool calls that the session logged after one cursor, up to and
       * with another, a page at a time: only what a prompt holds is kept.
       */
      const toolCallsBetween = Effect.fnUntraced(function* (
        sessionId: SessionId,
        after: number,
        upTo: number
      ) {
        const calls = new ToolCalls()
        let cursor = after
        while (cursor < upTo) {
          const { updates } = yield* log.readPage(sessionId, {
            afterCursor: cursor,
            limit: pageSize
          })
          if (updates.length === 0) break
          calls.add(updates.filter((update) => update.cursor <= upTo))
          cursor = updates.at(-1)?.cursor ?? upTo
        }
        return calls
      })

      const diffBetween = Effect.fnUntraced(function* (
        folder: string,
        from: Option.Option<Snapshot>,
        to: Option.Option<Snapshot>,
        sincePrevious: boolean
      ) {
        if (Option.isNone(from) || from.value.tree === null)
          return unavailable(
            sincePrevious
              ? "the Agent Manager has no snapshot of the folder at the previous check's boundary."
              : "the Agent Manager has no snapshot of the folder at the session's start."
          )
        if (Option.isNone(to) || to.value.tree === null)
          return unavailable("the Agent Manager could not take a snapshot of the folder now.")
        const [old, now] = [from.value.tree, to.value.tree]
        return yield* snapshots.diff(folder, old, now, maxDiffLength).pipe(
          Effect.map(({ text, dropped }): CheckerDiff => ({
            type: "diff",
            from: old,
            to: now,
            text,
            dropped
          })),
          Effect.catch((error) =>
            Effect.logWarning("The checker's diff failed", error).pipe(
              Effect.as(unavailable("git could not compare the snapshots."))
            )
          )
        )
      })

      /**
       * Closes a checker session once its first turn has ended, saying so
       * when it wrote no check. The transcript keeps why it failed.
       */
      const watch = (checkerId: SessionId) =>
        Effect.gen(function* () {
          yield* manager
            .updates(checkerId)
            .pipe(Stream.filter(isDone), Stream.take(1), Stream.runDrain)
          const run = yield* store.run(checkerId)
          if (Option.isSome(run) && run.value.checkId === null)
            yield* notice(
              checkerId,
              "The checker wrote no check",
              "Its turn ended without a check of the turn. The transcript above shows what it did."
            )
          yield* manager.close(checkerId)
          yield* store.pendingChanged.open
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(`Checker session ${checkerId} could not be closed`, cause)
          )
        )

      const startWatching = (checkerId: SessionId) =>
        FiberMap.run(watching, checkerId, watch(checkerId), { onlyIfMissing: true })

      const start = Effect.fn("Checker.start")(function* ({
        sessionId,
        workstreamId,
        turn
      }: CheckedInterval) {
        const existing = yield* sessions.findChecker(sessionId, workstreamId, turn)
        if (Option.isSome(existing)) {
          if (existing.value.closedAt === undefined) yield* startWatching(existing.value.id)
          return
        }
        const reporting = yield* sessions.get(sessionId)
        const { entries } = yield* coordinator.manager((client) =>
          client.ListEntries({ sessionId, workstreamId })
        )
        let previousTurn = 0
        const covered = new Set<EntryId>()
        for (const { body } of entries) {
          if (body.type !== "check") continue
          for (const { decisionId } of body.results) covered.add(decisionId)
          const checked = body.checkedTurn
          if (checked.id === sessionId && checked.turn < turn)
            previousTurn = Math.max(previousTurn, checked.turn)
        }
        const all = entries.filter(
          ({ id, body, session }) =>
            body.type === "decision" &&
            session?.id === sessionId &&
            session.turn <= turn &&
            !covered.has(id)
        )
        // The approved decisions the turns since the last check touched
        // (evidence-pointers-jira 0010), kept at their boundaries: those still
        // approved, while the session is in this workstream, longest
        // unjudged first.
        const touches = yield* store.touches({ sessionId, workstreamId, turn }, previousTurn)
        const touched =
          touches.length === 0
            ? []
            : (yield* coordinator.manager((client) => client.FindSessionWorkstream({ sessionId })))
                  .workstream?.id === workstreamId
              ? longestUnjudged(entries, judgeTouches(entries, sessionId, touches))
              : []
        // A refused or replayed write may leave no uncovered decisions, and
        // a person's review no approved decision to judge.
        if (all.length === 0 && touched.length === 0) return
        const decisions = all.slice(0, maxListLength)
        const stale = touched.slice(0, maxListLength)
        const reports = entries.filter(
          ({ body, session }) =>
            body.type === "report" &&
            session?.id === sessionId &&
            session.turn > previousTurn &&
            session.turn <= turn
        )
        const sincePrevious = previousTurn > 0
        const from = yield* store.snapshot(
          sessionId,
          sincePrevious ? turnPoint(previousTurn) : "start"
        )
        const to = yield* store.snapshot(sessionId, turnPoint(turn))
        const calls = yield* toolCallsBetween(
          sessionId,
          Option.match(from, { onNone: () => 0, onSome: ({ logCursor }) => logCursor }),
          Option.match(to, { onNone: () => 0, onSome: ({ logCursor }) => logCursor })
        )
        const settings = yield* store.settings
        const prompt = checkerPrompt({
          workstreamId,
          reportingSessionId: sessionId,
          turn,
          reports,
          decisions,
          decisionsLeftOut: all.length - decisions.length,
          stale,
          staleLeftOut: touched.length - stale.length,
          sincePrevious,
          rules: settings.rules,
          toolCalls: calls.lines(),
          toolCallsLeftOut: calls.leftOut,
          diff: yield* diffBetween(reporting.checkout.path, from, to, sincePrevious)
        })
        const agent = settings.agent ?? reporting.agent
        const model =
          settings.model ?? (agent === reporting.agent ? reporting.config.model : undefined)
        const created = yield* manager.create({
          projectId: reporting.projectId,
          agent,
          title: titleOf(reporting),
          ...(model === undefined ? {} : { model }),
          firstPrompt: {
            prompt: [{ type: "text", text: prompt }],
            idempotencyKey: `checker:${sessionId}:${workstreamId}:${turn}`,
            workstream: { type: "existing", workstreamId }
          },
          checker: {
            turn,
            reportingSessionId: sessionId,
            workstreamId,
            decisionIds: decisionIdsOf({ decisions }),
            staleIds: stale.map(({ decision }) => decision.id),
            folder: reporting.checkout.path
          }
        })
        yield* startWatching(created.id)
      })

      const startOrTell = (interval: CheckedInterval) =>
        start(interval).pipe(
          Effect.catch((error) =>
            error._tag === "StoreError" || error._tag === "CoordinatorConnectionError"
              ? Effect.fail(error)
              : Effect.logWarning(
                  `No checker for session ${interval.sessionId}, turn ${interval.turn}`,
                  error
                ).pipe(
                  Effect.andThen(
                    notice(
                      interval.sessionId,
                      "The checker could not start",
                      `No checker session could check turn ${interval.turn}. The Agent Manager's log has why.`
                    )
                  )
                )
          ),
          Effect.andThen(store.clearPending(interval))
        )

      // A checker that the last run left open is closed once its turn ends.
      const open = yield* store.openRuns.pipe(
        Effect.catch((error) =>
          Effect.logError("The open checker sessions could not be listed", error).pipe(
            Effect.as([])
          )
        )
      )
      for (const checkerId of open) yield* startWatching(checkerId)

      // Work already recorded before a shutdown or crash stays due. An open
      // checker blocks later turns in its own workstream until it finishes.
      // A check that fails waits to be retried, one second doubling up to 30,
      // for its own session alone: other sessions' checks go on meanwhile.
      yield* Effect.gen(function* () {
        const waiting = new Map<SessionId, { readonly until: number; readonly delay: number }>()
        while (true) {
          yield* store.pendingChanged.close
          const now = yield* Clock.currentTimeMillis
          for (const [id, { until }] of waiting) if (until <= now) waiting.delete(id)
          // Waiting sessions stay left out until their time, even once retried.
          const left = [...waiting.keys()]
          const read = yield* Effect.result(store.nextPendingExcept(left))
          if (Result.isFailure(read)) {
            // Its own store: nothing is due for one session more than another.
            yield* Effect.logWarning("The checker worker could not read its work", read.failure)
            yield* Effect.sleep(1000)
            continue
          }
          const due = read.success
          if (Option.isSome(due)) {
            const { sessionId } = due.value
            yield* startOrTell(due.value).pipe(
              Effect.matchEffect({
                onSuccess: () => Effect.sync(() => waiting.delete(sessionId)),
                onFailure: (error) =>
                  Effect.gen(function* () {
                    const delay = Math.min((waiting.get(sessionId)?.delay ?? 500) * 2, 30_000)
                    yield* Effect.logWarning(
                      `The check of session ${sessionId} will retry in ${delay} ms`,
                      error
                    )
                    waiting.set(sessionId, {
                      until: (yield* Clock.currentTimeMillis) + delay,
                      delay
                    })
                  })
              })
            )
            continue
          }
          const next = Math.min(...[...waiting.values()].map(({ until }) => until))
          yield* next === Infinity
            ? store.pendingChanged.await
            : Effect.raceFirst(store.pendingChanged.await, Effect.sleep(Math.max(next - now, 0)))
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("The checker worker stopped", cause)
        ),
        Effect.forkScoped
      )

      return Checker.of({ settings: store.settings, setSettings })
    })
  )
}
