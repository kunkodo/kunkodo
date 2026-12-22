import {
  workflowMessageCut,
  type Prompt,
  SessionId,
  UserMessageId,
  type WorkflowAgentResult,
  WorkflowStepOrigin,
  EntryId
} from "@kunkodo/protocol"
import {
  AgentSteps,
  activityName,
  completeAgentStep,
  WorkflowEngine,
  WorkflowStepError
} from "@kunkodo/workflow"
import {
  Context,
  Effect,
  FiberMap,
  Layer,
  Option,
  RcMap,
  Schedule,
  Schema,
  Semaphore,
  Stream
} from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { SessionManager } from "./SessionManager.ts"
import { storeFailures } from "./StoreFailure.ts"
import { WorkflowStore, type WorkflowWait } from "./WorkflowStore.ts"

const maxLastMessage = 20_000
const retry = Schedule.spaced("2 seconds")

const keyOf = (origin: WorkflowStepOrigin) =>
  `workflow:${origin.runId}:${activityName(origin.stepId, origin.iteration)}`

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const engine = yield* WorkflowEngine.Engine
  const sessions = yield* SessionManager
  const coordinator = yield* CoordinatorConnection
  const store = yield* WorkflowStore
  const watches = yield* FiberMap.make<string>()
  const locks = yield* RcMap.make({
    lookup: (_id: WorkflowStepOrigin["runId"]) => Semaphore.make(1)
  })
  const withRun = <A, E, R>(runId: WorkflowStepOrigin["runId"], work: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const lock = yield* RcMap.get(locks, runId)
        return yield* lock.withPermit(work)
      })
    )
  const readPrompt = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: SessionId, messageId: UserMessageId }),
    Result: Schema.Struct({
      dispatch: Schema.NullOr(Schema.Natural),
      dropped: Schema.NullOr(Schema.Finite),
      failed: Schema.Literals([0, 1]),
      turn: Schema.Natural,
      endedAt: Schema.NullOr(Schema.Natural)
    }),
    execute: ({ sessionId, messageId }) => sql`
      SELECT p.dispatch_cursor AS dispatch, p.dropped_at AS dropped, p.workflow_failure AS failed,
        (SELECT COUNT(*) FROM prompts d WHERE d.session_id = p.session_id
          AND d.dispatch_cursor <= p.dispatch_cursor) AS turn,
        (SELECT MIN(u.cursor) FROM session_updates u
          WHERE u.session_id = p.session_id AND u.cursor > p.dispatch_cursor
            AND json_valid(u.update_json) AND json_extract(u.update_json, '$.sessionUpdate') = 'state_update'
            AND json_extract(u.update_json, '$.state') = 'idle') AS endedAt
      FROM prompts p WHERE p.session_id = ${sessionId} AND p.message_id = ${messageId}
    `
  })
  const promptOfStep = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ sessionId: SessionId, messageId: UserMessageId }),
    execute: (key) => sql`
      SELECT session_id AS sessionId, message_id AS messageId FROM prompts
      WHERE key_scope = 'event' AND idempotency_key = ${key}
    `
  })
  const firstPrompt = SqlSchema.findOne({
    Request: SessionId,
    Result: Schema.Struct({ messageId: UserMessageId }),
    execute: (id) =>
      sql`SELECT message_id AS messageId FROM prompts WHERE session_id = ${id} ORDER BY cursor LIMIT 1`
  })
  const decisionsIn = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: SessionId, turn: Schema.Natural }),
    Result: Schema.Struct({ id: EntryId }),
    execute: ({ sessionId, turn }) => sql`
      SELECT decision_id AS id FROM workflow_decisions
      WHERE session_id = ${sessionId} AND turn = ${turn} ORDER BY decision_id LIMIT 100
    `
  })

  const readResult = Effect.fn("WorkflowAgentSteps.readResult")(
    function* (wait: WorkflowWait) {
      const { sessionId, messageId } = wait
      const prompt = yield* readPrompt({ sessionId, messageId })
      if (Option.isNone(prompt))
        return Option.some<WorkflowAgentResult>({ ended: "failed", decisions: [], lastMessage: "" })
      const { dropped, dispatch, endedAt, turn, failed } = prompt.value
      if (dropped !== null)
        return Option.some<WorkflowAgentResult>({
          ended: failed ? "failed" : "cancelled",
          decisions: [],
          lastMessage: ""
        })
      if (dispatch === null || endedAt === null) return Option.none<WorkflowAgentResult>()

      let messageIdOfLast: string | undefined
      let lastMessage = ""
      let cut = false
      let ended: WorkflowAgentResult["ended"] = "failed"
      for (let after = dispatch; after < endedAt;) {
        const { updates } = yield* sessions.readUpdates(sessionId, {
          afterCursor: after,
          limit: 100
        })
        if (updates.length === 0) break
        for (const { cursor, update } of updates) {
          after = cursor
          if (cursor > endedAt) break
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            if (messageIdOfLast !== update.messageId) {
              messageIdOfLast = update.messageId
              lastMessage = ""
              cut = false
            }
            const available = maxLastMessage - lastMessage.length
            if (update.content.text.length > available) cut = true
            lastMessage += update.content.text.slice(0, available)
          }
          if (cursor === endedAt && update.sessionUpdate === "state_update")
            ended =
              update.stopReason === "cancelled"
                ? "cancelled"
                : update.stopReason === "end_turn"
                  ? "completed"
                  : "failed"
        }
      }
      // Keep trimming and the truncation boundary deterministic across replays.
      if (cut) lastMessage = lastMessage.slice(0, maxLastMessage - workflowMessageCut.length)
      lastMessage = lastMessage.trim().replace(/[\uD800-\uDFFF]/gu, "�")
      const decisions = yield* decisionsIn({ sessionId, turn })
      return Option.some<WorkflowAgentResult>({
        ended,
        decisions: decisions.map(({ id }) => id),
        lastMessage: cut ? lastMessage + workflowMessageCut : lastMessage
      })
    },
    Effect.catchTags(storeFailures("WorkflowAgentSteps.readResult"))
  )

  const awaitResult = Effect.fn("WorkflowAgentSteps.awaitResult")(function* (wait: WorkflowWait) {
    const session = yield* sessions.get(wait.sessionId)
    const prior = yield* readResult(wait)
    if (Option.isSome(prior)) return prior.value
    const result = yield* sessions.updates(wait.sessionId, session.headCursor).pipe(
      Stream.filter(
        ({ update }) =>
          update.sessionUpdate === "state_update" ||
          update.sessionUpdate === "notice" ||
          update.sessionUpdate === "session_info_update"
      ),
      Stream.mapEffect(() => readResult(wait)),
      Stream.filter(Option.isSome),
      Stream.runHead
    )
    return Option.isSome(result)
      ? result.value.value
      : ({ ended: "failed", decisions: [], lastMessage: "" } satisfies WorkflowAgentResult)
  })

  const watch = Effect.fn("WorkflowAgentSteps.watch")(function* (wait: WorkflowWait) {
    const { origin, token } = wait
    yield* FiberMap.run(
      watches,
      `${origin.runId}:${activityName(origin.stepId, origin.iteration)}`,
      { onlyIfMissing: true }
    )(
      awaitResult(wait).pipe(
        Effect.catchTag("SessionNotFound", () =>
          Effect.succeed<WorkflowAgentResult>({ ended: "failed", decisions: [], lastMessage: "" })
        ),
        Effect.flatMap((result) => completeAgentStep(origin, token, result)),
        Effect.provideService(WorkflowEngine.Engine, engine),
        Effect.retry(retry)
      )
    )
  })

  const start: AgentSteps["Service"]["start"] = Effect.fn("WorkflowAgentSteps.start")(
    (run, origin, step, previousSession, token) =>
      withRun(
        origin.runId,
        Effect.gen(function* () {
          yield* store.writable(origin.runId)
          const prior = yield* store.readStep(origin)
          const waiting = Option.getOrUndefined(prior)?.wait
          if (waiting != null) {
            yield* watch(waiting)
            return waiting.sessionId
          }
          const key = keyOf(origin)
          const existing = yield* promptOfStep(key)
          const prompt: Prompt = [{ type: "text", text: step.prompt }]
          let sessionId: SessionId
          let messageId: UserMessageId
          if (Option.isSome(existing)) {
            sessionId = existing.value.sessionId
            messageId = existing.value.messageId
          } else if (step.session === "continue" && previousSession !== undefined) {
            sessionId = previousSession
            const previous = yield* sessions.get(previousSession)
            const { workstream } = yield* coordinator.manager((client) =>
              client.FindSessionWorkstream({ sessionId })
            )
            if (workstream?.id !== run.workstreamId)
              return yield* new WorkflowStepError({
                reason: "The previous session is no longer in the workflow's workstream."
              })
            if (previous.config.mode !== step.mode)
              yield* sessions.setConfig(sessionId, "mode", step.mode)
            if (step.model !== undefined && previous.config.model !== step.model)
              yield* sessions.setConfig(sessionId, "model", step.model)
            const accepted = yield* sessions.workflowPrompt(sessionId, prompt, key, origin)
            messageId = accepted.messageId
          } else {
            const created = yield* sessions.create({
              projectId: run.projectId,
              agent: step.agent,
              mode: step.mode,
              ...(step.model === undefined ? {} : { model: step.model }),
              workflow: { step: origin, run },
              firstPrompt: {
                prompt,
                idempotencyKey: key,
                workstream: { type: "existing", workstreamId: run.workstreamId }
              }
            })
            sessionId = created.id
            const found = yield* firstPrompt(sessionId)
            messageId = found.messageId
          }
          const wait = { origin, token, sessionId, messageId }
          yield* store.recordWait(wait)
          yield* watch(wait)
          return sessionId
        })
      ),
    Effect.catchDefect((defect) =>
      Effect.logError("Workflow agent step failed unexpectedly", defect).pipe(
        Effect.andThen(
          Effect.fail(
            new WorkflowStepError({
              reason: "The Agent Manager could not start the workflow's agent turn."
            })
          )
        )
      )
    ),
    Effect.mapError((error) =>
      error instanceof WorkflowStepError
        ? error
        : new WorkflowStepError({
            reason: error.message || "The Agent Manager could not start the workflow's agent turn."
          })
    )
  )

  const recover = Effect.fn("WorkflowAgentSteps.recover")(function* () {
    for (const { wait } of yield* store.waiting) yield* watch(wait)
  })

  const cancel = Effect.fn("WorkflowAgentSteps.cancel")(function* (
    origin: WorkflowStepOrigin | null
  ) {
    if (origin === null) return
    const row = yield* store.readStep(origin)
    const wait =
      Option.getOrUndefined(row)?.wait ??
      Option.getOrUndefined(
        yield* promptOfStep(keyOf(origin)).pipe(
          Effect.catchTags(storeFailures("WorkflowAgentSteps.cancel"))
        )
      )
    if (wait == null) return
    yield* sessions
      .cancelWorkflowPrompt(wait.sessionId, wait.messageId)
      .pipe(Effect.catchTag("SessionNotFound", () => Effect.void))
  })

  return { start, recover, cancel, withRun }
})

export class WorkflowAgentSteps extends Context.Service<
  WorkflowAgentSteps,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowAgentSteps") {
  static readonly layer = Layer.effect(this, make)
  static readonly steps = Layer.effect(
    AgentSteps,
    Effect.map(this, ({ start }) => AgentSteps.of({ start }))
  )
}
