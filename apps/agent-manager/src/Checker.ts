import {
  type AgentError,
  CheckerAgentChanged,
  type CheckerSettings,
  type CheckerSettingsChange,
  type Entry,
  type InvalidConfigOption,
  maxListLength,
  type Session,
  type SessionId,
  type SessionUpdateEnvelope,
  type StoreError
} from "@kunkodo/protocol"
import { Cause, Context, Effect, FiberMap, FiberSet, Layer, Option, Stream } from "effect"
import { AgentDrivers } from "./AgentDrivers.ts"
import { CheckerStore, type Snapshot } from "./CheckerStore.ts"
import {
  type CheckerDiff,
  checkerPrompt,
  decisionIdsOf,
  maxDiffLength,
  ToolCalls
} from "./CheckerPrompt.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { SessionManager, snapshotTime } from "./SessionManager.ts"
import { SessionStore } from "./SessionStore.ts"
import { Snapshots } from "./Snapshots.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { UpdateLog } from "./UpdateLog.ts"

// The checker (decision-review 0003, 0011): at each report of an agent, a
// session of its own that reads the evidence and writes a check.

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
    update.title.endsWith(" could not start"))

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
    /**
     * Called once a session's agent has written a report. Keeps a snapshot of
     * the session's folder and how far its log is, once per report, and, when
     * the checker is on, starts one in the background. Never fails, and does
     * nothing for a checker session's own report.
     */
    reported(sessionId: SessionId, report: Entry): Effect.Effect<void>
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
      const starting = yield* FiberSet.make<void, never>()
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
              ? "the Agent Manager has no snapshot of the folder at the previous report."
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
              "Its turn ended without a check of the report. The transcript above shows what it did."
            )
          yield* manager.close(checkerId)
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(`Checker session ${checkerId} could not be closed`, cause)
          )
        )

      const startWatching = (checkerId: SessionId) =>
        FiberMap.run(watching, checkerId, watch(checkerId), { onlyIfMissing: true })

      const start = Effect.fn("Checker.start")(function* (
        session: Session,
        report: Entry,
        settings: CheckerSettings
      ) {
        const { entries } = yield* coordinator.manager((client) =>
          client.ListEntries({ sessionId: session.id, workstreamId: report.workstreamId })
        )
        const at = entries.findIndex(({ id }) => id === report.id)
        const before = at === -1 ? [] : entries.slice(0, at)
        const ofSession = (entry: Entry) => entry.session?.id === session.id
        const previous = before.findLast(
          (entry) => ofSession(entry) && entry.body.type === "report"
        )
        const since = previous === undefined ? before : before.slice(before.indexOf(previous) + 1)
        const all = since.filter((entry) => ofSession(entry) && entry.body.type === "decision")
        const decisions = all.slice(0, maxListLength)
        const sincePrevious = previous !== undefined
        const from = yield* store.snapshot(session.id, previous?.id ?? "start")
        const to = yield* store.snapshot(session.id, report.id)
        const calls = yield* toolCallsBetween(
          session.id,
          Option.match(from, { onNone: () => 0, onSome: ({ logCursor }) => logCursor }),
          Option.match(to, {
            onNone: () => session.headCursor,
            onSome: ({ logCursor }) => logCursor
          })
        )
        const prompt = checkerPrompt({
          workstreamId: report.workstreamId,
          reportingSessionId: session.id,
          report,
          decisions,
          decisionsLeftOut: all.length - decisions.length,
          sincePrevious,
          rules: settings.rules,
          toolCalls: calls.lines(),
          toolCallsLeftOut: calls.leftOut,
          diff: yield* diffBetween(session.checkout.path, from, to, sincePrevious)
        })
        const agent = settings.agent ?? session.agent
        const model = settings.model ?? (agent === session.agent ? session.config.model : undefined)
        const created = yield* manager.create({
          projectId: session.projectId,
          agent,
          title: titleOf(session),
          ...(model === undefined ? {} : { model }),
          firstPrompt: {
            prompt: [{ type: "text", text: prompt }],
            // One checker per report, also when this runs again.
            idempotencyKey: `checker:${report.id}`,
            workstream: { type: "existing", workstreamId: report.workstreamId }
          },
          checker: {
            reportId: report.id,
            reportingSessionId: session.id,
            workstreamId: report.workstreamId,
            decisionIds: decisionIdsOf({ decisions }),
            folder: session.checkout.path
          }
        })
        yield* startWatching(created.id)
      })

      /**
       * Starts a checker, or says in the reporting session why it could not.
       * Either way the report is no longer due one.
       */
      const startOrTell = (session: Session, report: Entry, settings: CheckerSettings) =>
        start(session, report, settings).pipe(
          Effect.catchCause((cause) =>
            // Stopped, as the Agent Manager is: still due, for the next start.
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(`No checker for the report ${report.id}`, cause).pipe(
                  Effect.andThen(
                    notice(
                      session.id,
                      "The checker could not start",
                      "The report was written, but no checker session checks it. The Agent Manager's log has why."
                    )
                  )
                )
          ),
          Effect.andThen(
            store.clearPending(session.id, report.id).pipe(Effect.ignore({ log: true }))
          )
        )

      const reported = Effect.fn("Checker.reported")(
        function* (sessionId: SessionId, report: Entry) {
          const session = yield* sessions.get(sessionId)
          // A checker writes no reports, and never starts another.
          if (session.checker !== undefined) return
          const tree =
            session.checkout.type === "unknown"
              ? null
              : yield* snapshots.take(session.checkout.path).pipe(
                  Effect.timeoutOption(snapshotTime),
                  Effect.map(Option.getOrNull),
                  Effect.catch((error) =>
                    Effect.logWarning(`Session ${sessionId}: no snapshot at a report`, error).pipe(
                      Effect.as(null)
                    )
                  )
                )
          const settings = yield* store.settings
          // Due a checker from here on: a crash before its session exists
          // leaves it for the next start.
          const first = yield* store.recordSnapshot(
            sessionId,
            report.id,
            { tree, logCursor: session.headCursor },
            settings.enabled ? report : undefined
          )
          // A report written again, as after a lost answer, is checked once.
          if (!first || !settings.enabled) return
          yield* FiberSet.run(starting, startOrTell(session, report, settings))
        },
        Effect.catchCause((cause) =>
          Effect.logError("A report could not be prepared for the checker", cause)
        )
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

      // And a report that was due a checker when the last run ended gets one,
      // with the settings as they are now.
      const due = yield* store.pendingReports.pipe(
        Effect.catch((error) =>
          Effect.logError("The reports due a checker could not be listed", error).pipe(
            Effect.as([])
          )
        )
      )
      for (const { sessionId, report } of due)
        yield* Effect.gen(function* () {
          const session = yield* sessions.get(sessionId)
          yield* FiberSet.run(starting, startOrTell(session, report, yield* store.settings))
        }).pipe(Effect.ignore({ log: true }))

      return Checker.of({ settings: store.settings, setSettings, reported })
    })
  )
}
