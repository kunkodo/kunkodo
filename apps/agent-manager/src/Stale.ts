import { type SessionId } from "@kunkodo/protocol"
import { Cause, Effect, Layer, Option } from "effect"
import { CheckerStore, type SessionTurn, turnPoint } from "./CheckerStore.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { SessionStore } from "./SessionStore.ts"
import { Snapshots } from "./Snapshots.ts"
import { noticeOf, touchedDecisions } from "./StaleOverlap.ts"

// Stale in the Agent Manager (evidence-pointers-jira 0003, 0010): after each
// boundary of an ordinary session, the files its turn changed against the
// evidence of the approved decisions in the session's workstream. What it
// touched becomes a notice for the session's next prompt and, with the
// checker on, a check of the turn. Outside the session lock: git and the
// Coordinator are read here, never on the prompt path.

const nothing = new Set<string>()

/** Scans the boundaries in order. Nothing here delays the next prompt. */
export const StaleLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* CheckerStore
    const sessions = yield* SessionStore
    const snapshots = yield* Snapshots
    const coordinator = yield* CoordinatorConnection

    /** What the turn changed, from its snapshot and the one before. Never fails for git. */
    const changedFiles = Effect.fnUntraced(function* (sessionId: SessionId, turn: number) {
      const before = yield* store.snapshot(sessionId, turn === 1 ? "start" : turnPoint(turn - 1))
      const after = yield* store.snapshot(sessionId, turnPoint(turn))
      const [from, to] = [Option.getOrUndefined(before)?.tree, Option.getOrUndefined(after)?.tree]
      // Without both trees, what the turn changed is unknown: nothing to compare.
      if (from == null || to == null || from === to) return nothing
      const session = yield* sessions.get(sessionId)
      return yield* snapshots.changedPaths(session.checkout.path, from, to).pipe(
        Effect.timeoutOption("30 seconds"),
        Effect.map(Option.match({ onNone: () => nothing, onSome: ({ paths }) => paths })),
        Effect.catch((error) =>
          Effect.logWarning("Git could not list the turn's changed files", error).pipe(
            Effect.as(nothing)
          )
        )
      )
    })

    const scan = Effect.fn("Stale.scan")(function* ({ sessionId, turn }: SessionTurn) {
      const changed = yield* changedFiles(sessionId, turn)
      // Most turns change nothing, and ask the Coordinator nothing.
      if (changed.size === 0) return undefined
      const { workstream } = yield* coordinator.manager((client) =>
        client.FindSessionWorkstream({ sessionId })
      )
      if (workstream === null) return undefined
      const { entries } = yield* coordinator.manager((client) =>
        client.ListEntries({ sessionId, workstreamId: workstream.id })
      )
      const session = yield* sessions.get(sessionId)
      const touched = touchedDecisions({
        entries,
        sessionId,
        turn,
        projectId: session.projectId,
        changed
      })
      if (touched.length === 0) return undefined
      const { enabled } = yield* store.settings
      return {
        workstreamId: workstream.id,
        notice: noticeOf(workstream.id, turn, touched),
        touches: touched.map(({ decisionId, files }) => ({ decisionId, files })),
        check: enabled
      }
    })

    const settle = (due: SessionTurn) => {
      const drop = (error: unknown) =>
        Effect.logWarning(
          `No stale scan for session ${due.sessionId}, turn ${due.turn}`,
          error
        ).pipe(Effect.andThen(store.finishScan(due)))
      return scan(due).pipe(
        Effect.flatMap((found) => store.finishScan(due, found)),
        Effect.catchTags({
          SessionNotFound: drop,
          WorkstreamNotFound: drop,
          // No Coordinator on this machine: no workstream, so no decisions.
          CoordinatorConnectionError: (error) =>
            error.step === "token" ? store.finishScan(due) : Effect.fail(error)
        })
      )
    }

    yield* Effect.gen(function* () {
      let retryDelay = 1000
      while (true) {
        yield* Effect.gen(function* () {
          yield* store.scanChanged.close
          const due = yield* store.nextScan
          if (Option.isSome(due)) yield* settle(due.value)
          else yield* store.scanChanged.await
          retryDelay = 1000
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("The stale scan will retry", error)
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
          : Effect.logError("The stale scan stopped", cause)
      ),
      Effect.forkScoped
    )
  })
)
