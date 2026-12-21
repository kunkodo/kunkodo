import { type EvidenceEntryInput, maxListLength, type SessionId } from "@kunkodo/protocol"
import { Cause, Effect, Layer, Option } from "effect"
import { authorNames } from "./AgentDrivers.ts"
import { CheckerStore, type PendingEvidence, turnPoint } from "./CheckerStore.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { type EvidenceDiff } from "./EvidenceDiff.ts"
import { SessionStore } from "./SessionStore.ts"
import { Snapshots } from "./Snapshots.ts"
import { TestRuns } from "./TestRuns.ts"
import { UpdateLog } from "./UpdateLog.ts"

const missingDiff: EvidenceDiff = { files: [], diff: "", cut: true }
const missingCommits = { commits: [], cut: true }

/** Sends captured turn evidence in order. Nothing here delays the next prompt. */
export const EvidenceLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* CheckerStore
    const sessions = yield* SessionStore
    const snapshots = yield* Snapshots
    const log = yield* UpdateLog
    const coordinator = yield* CoordinatorConnection

    const testsBetween = Effect.fnUntraced(function* (id: SessionId, from: number, to: number) {
      const tests = new TestRuns()
      let afterCursor = Math.max(0, from - 1)
      while (afterCursor < to) {
        const updates = yield* log.read(id, { afterCursor, limit: 1000 })
        const last = updates.at(-1)
        if (last === undefined) break
        tests.add(updates.filter(({ cursor }) => cursor <= to))
        afterCursor = last.cursor
      }
      return tests.result
    })

    const prepare = Effect.fn("Evidence.prepare")(function* (pending: PendingEvidence) {
      const { sessionId, workstreamId, turn } = pending
      const { entries } = yield* coordinator.manager((client) =>
        client.ListEntries({ sessionId, workstreamId })
      )
      const covered = new Set<string>()
      for (const { body } of entries) {
        if (body.type !== "evidence" || body.turn.id !== sessionId) continue
        if (body.turn.turn === turn) return
        for (const id of [...body.decisions, ...body.lateDecisions]) covered.add(id)
      }
      const decisions = []
      const lateDecisions = []
      for (const entry of entries) {
        if (entry.body.type !== "decision" || entry.session?.id !== sessionId) continue
        if (entry.session.turn === turn) decisions.push(entry.id)
        if (pending.late === 1 && entry.session.turn === turn - 1 && !covered.has(entry.id))
          lateDecisions.push(entry.id)
      }
      if (decisions.length === 0 && lateDecisions.length === 0) return
      if (decisions.length > maxListLength) {
        yield* Effect.logWarning(
          `Evidence for session ${sessionId}, turn ${turn} exceeds the decision limit`,
          { decisions: decisions.length, lateDecisions: lateDecisions.length }
        )
        return
      }

      const omittedLate = Math.max(0, lateDecisions.length - maxListLength)
      if (omittedLate > 0)
        yield* Effect.logWarning(
          `Evidence for session ${sessionId}, turn ${turn} omits late decisions beyond the limit`,
          { omitted: lateDecisions.slice(maxListLength) }
        )

      const session = yield* sessions.get(sessionId)
      const before = Option.getOrUndefined(
        yield* store.snapshot(sessionId, turn === 1 ? "start" : turnPoint(turn - 1))
      )
      const after = Option.getOrUndefined(yield* store.snapshot(sessionId, turnPoint(turn)))
      if (after === undefined) return
      const start = yield* log.turnStart(sessionId, turn)
      const fromCursor = Math.min(
        after.logCursor,
        Option.getOrElse(start, () => (before?.logCursor ?? 0) + 1)
      )
      const span = { fromCursor, toCursor: after.logCursor }
      const path = session.checkout.path
      const diff =
        before?.tree == null || after.tree === null
          ? missingDiff
          : yield* snapshots.evidenceDiff(path, before.tree, after.tree).pipe(
              Effect.timeoutOption("30 seconds"),
              Effect.map(Option.getOrElse(() => missingDiff)),
              Effect.catch((error) =>
                Effect.logWarning("Git could not compare the turn snapshots", error).pipe(
                  Effect.as(missingDiff)
                )
              )
            )
      const commits =
        before?.head == null || after.head === null
          ? missingCommits
          : yield* snapshots.commits(path, before.head, after.head).pipe(
              Effect.timeoutOption("30 seconds"),
              Effect.map(Option.getOrElse(() => missingCommits)),
              Effect.catch((error) =>
                Effect.logWarning("Git could not list the turn's commits", error).pipe(
                  Effect.as(missingCommits)
                )
              )
            )
      const tests = yield* testsBetween(sessionId, fromCursor, after.logCursor)
      return {
        type: "evidence",
        turn: { id: sessionId, turn },
        project: session.projectId,
        decisions,
        lateDecisions: lateDecisions.slice(0, maxListLength),
        ...diff,
        commits: commits.commits,
        tests: tests.tests,
        cut:
          diff.cut ||
          commits.cut ||
          tests.cut ||
          omittedLate > 0 ||
          (Option.isNone(start) && before === undefined),
        span
      } satisfies EvidenceEntryInput
    })

    const send = Effect.fn("Evidence.send")(function* (pending: PendingEvidence) {
      const { sessionId, turn, workstreamId } = pending
      const entry = pending.payload ?? (yield* prepare(pending))
      if (entry === undefined) return
      const { agent } = yield* sessions.get(sessionId)
      // Commit the exact payload before sending. A lost reply and a restart
      // replay the same key and body even if git has since pruned its trees.
      if (pending.payload === null) yield* store.saveEvidence(pending, entry)
      yield* coordinator.manager((client) =>
        client.WriteSessionEvidence({
          session: entry.turn,
          workstreamId,
          agent: authorNames[agent] ?? agent,
          entry,
          idempotencyKey: `evidence:${turn}:${workstreamId}`
        })
      )
    })

    const deliver = (pending: PendingEvidence) => {
      const refuse = (error: unknown) =>
        Effect.logWarning(
          `Evidence could not be written for session ${pending.sessionId}, turn ${pending.turn}`,
          error
        ).pipe(Effect.andThen(store.clearEvidence(pending)))

      return send(pending).pipe(
        Effect.andThen(store.clearEvidence(pending)),
        Effect.catchTags({
          CheckerWriteForbidden: refuse,
          SessionNotAttached: refuse,
          SessionNotFound: refuse,
          NotSessionWorkstream: refuse,
          NotSessionTurn: refuse,
          TurnEvidenceExists: refuse,
          IdempotencyKeyReused: refuse,
          WorkstreamNotFound: refuse,
          InvalidDecisionReference: (error) =>
            pending.rebuilt === 0 &&
            (error.problem === "unlisted" || error.problem === "already_evidenced")
              ? // A decision won the race. The Coordinator refused this body,
                // so rebuild it once, including across restarts.
                store.saveEvidence(pending, null)
              : refuse(error)
        })
      )
    }

    yield* Effect.gen(function* () {
      let retryDelay = 1000
      while (true) {
        yield* Effect.gen(function* () {
          yield* store.evidenceChanged.close
          const due = yield* store.nextEvidence
          if (Option.isSome(due)) yield* deliver(due.value)
          else yield* store.evidenceChanged.await
          retryDelay = 1000
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("The evidence worker will retry", error)
              yield* Effect.sleep(retryDelay)
              retryDelay = Math.min(retryDelay * 2, 30_000)
            })
          )
        )
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("The evidence worker stopped", cause)
      ),
      Effect.forkScoped
    )
  })
)
