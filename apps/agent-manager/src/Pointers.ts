import { type JiraSites, type SessionId, type WorkstreamId } from "@kunkodo/protocol"
import { Cause, Effect, Layer, Option } from "effect"
import { authorNames } from "./AgentDrivers.ts"
import { CheckerStore, type PendingPointers } from "./CheckerStore.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { serveFairly } from "./FairRetries.ts"
import { PointerActions } from "./PointerActions.ts"
import { SessionStore } from "./SessionStore.ts"
import { UpdateLog } from "./UpdateLog.ts"

/**
 * Reads only the completed turn, including the output chunks Codex streamed.
 * `sites` are the Jira sites the engineer added, asked for only when the turn
 * called Atlassian's server.
 */
export const pointersBetween = Effect.fnUntraced(function* (
  log: UpdateLog["Service"],
  id: SessionId,
  turn: number,
  to: number,
  sites: Effect.Effect<JiraSites>
) {
  const start = yield* log.turnStart(id, turn)
  if (Option.isNone(start)) return []
  const actions = new PointerActions()
  let afterCursor = start.value
  while (afterCursor < to) {
    const page = yield* log.readToolUpdates(id, afterCursor, to)
    const last = page.at(-1)
    if (last === undefined) break
    for (const { update } of page) {
      if (update.sessionUpdate === "tool_call_update") actions.add(update)
      else if (update.sessionUpdate === "tool_call_content_chunk")
        actions.chunk(update.toolCallId, update.content)
    }
    afterCursor = last.cursor
  }
  if (actions.namesJira) actions.sites = yield* sites
  return actions.observations
})

/** Deliver the oldest action of each session without holding its turn lock. */
export const PointersLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* CheckerStore
    const sessions = yield* SessionStore
    const coordinator = yield* CoordinatorConnection

    const destination = Effect.fn("Pointers.destination")(function* (pending: PendingPointers) {
      const { sessionId, workstreamId } = pending
      if (workstreamId !== null) return workstreamId
      const { workstream } = yield* coordinator.manager((client) =>
        client.FindSessionWorkstream({ sessionId })
      )
      return workstream?.id
    })

    const send = Effect.fn("Pointers.send")(function* (
      pending: PendingPointers,
      workstreamId: WorkstreamId
    ) {
      const { sessionId, turn, actions, next } = pending
      const action = actions[next]
      if (action === undefined) return
      const { agent, checker } = yield* sessions.get(sessionId)
      if (checker !== undefined) return
      const session = { id: sessionId, turn }
      yield* coordinator.manager((client) =>
        client.WriteSessionPointer({
          session,
          workstreamId,
          agent: authorNames[agent] ?? agent,
          idempotencyKey: `pointer:${turn}:${next}`,
          entry: { type: "pointer", turn: session, ...action }
        })
      )
    })

    const deliver = Effect.fn("Pointers.deliver")(function* (pending: PendingPointers) {
      const { sessionId, turn, next } = pending
      const refuse = (error: unknown) =>
        Effect.logWarning(`Pointer ${next} refused for session ${sessionId}, turn ${turn}`, error)
      const workstreamId = yield* destination(pending)
      if (workstreamId === undefined) return yield* store.clearPointers(pending)
      if (pending.workstreamId === null) yield* store.bindPointers(pending, workstreamId)
      yield* send(pending, workstreamId).pipe(
        Effect.catchTags({
          CheckerWriteForbidden: refuse,
          // A host the Coordinator reads otherwise: a definite refusal.
          ForgeItemNotRecognised: refuse,
          SessionNotAttached: refuse,
          SessionNotFound: refuse,
          NotSessionWorkstream: refuse,
          NotSessionTurn: refuse,
          SessionNotOnMachine: refuse,
          IdempotencyKeyReused: refuse
        })
      )
      if (next + 1 === pending.actions.length) yield* store.clearPointers(pending)
      else yield* store.advancePointers(pending)
    })

    yield* serveFairly({
      name: "pointer worker",
      due: store.duePointers,
      keyOf: ({ sessionId }) => sessionId,
      changed: store.pointersChanged,
      run: deliver
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("The pointer worker stopped", cause)
      ),
      Effect.forkScoped
    )
  })
)
