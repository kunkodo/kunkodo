import {
  ChangeCursor,
  CheckerWriteForbidden,
  type DisplayName,
  type EntrySessionStamp,
  type IdempotencyKeyReused,
  type InvalidWorkflowDefinition,
  type NamedMember,
  readWorkflowDefinition,
  type SessionNotOnMachine,
  type StoreError,
  Workflow,
  WorkflowId,
  workflowNameKey,
  WorkflowNameTaken,
  WorkflowNotFound,
  WorkflowVersion,
  WorkflowVersionConflict,
  WorkflowVersionNumber
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange } from "./ChangeLog.ts"
import { makeEventRows } from "./EventRows.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { JiraSites } from "./JiraSites.ts"
import { makeWrites, type ManagerWrite } from "./Keyed.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"
import { makeWorkflowRows, StoredWorkflowVersion } from "./WorkflowRows.ts"

/** A version as written, its workflow with it, and the cursor of its change. */
export const WrittenWorkflowVersion = Schema.Struct({
  workflow: Workflow,
  version: WorkflowVersion,
  cursor: ChangeCursor
})
export type WrittenWorkflowVersion = typeof WrittenWorkflowVersion.Type

export interface NewWorkflowVersion {
  readonly session: EntrySessionStamp
  readonly agent: typeof DisplayName.Type
  /** Whose machine the session is on, read in the write's transaction. */
  readonly member?: Effect.Effect<NamedMember, StoreError>
  /** The workflow it is a version of, and the version it is based on; none for a new one. */
  readonly versionOf?: { readonly workflowId: WorkflowId; readonly basedOn: number }
  /** As the agent gave it. */
  readonly definition: unknown
}

/**
 * The library of workflows (workflows 0002, 0008): each workflow, by a name no
 * other has, and its versions, which are only ever added. Writes as
 * `WorkstreamStore` does. A version is written for an ordinary session's
 * agent; enabling one is the Agent Manager's, and its subscription is in
 * `EventStore`.
 */
export class WorkflowStore extends Context.Service<
  WorkflowStore,
  {
    /** By name. */
    readonly listWorkflows: Effect.Effect<ReadonlyArray<Workflow>, StoreError>
    /** With one of its versions: the latest unless one is named. */
    getWorkflow(
      workflowId: WorkflowId,
      version?: number
    ): Effect.Effect<
      { readonly workflow: Workflow; readonly version: WorkflowVersion },
      WorkflowNotFound | StoreError
    >
    /**
     * Reads the definition, and saves it as a new workflow or as the next
     * version of one, whose latest must still be the one it is based on. Its
     * key is in the session's scope.
     */
    writeVersion(
      from: ManagerWrite,
      input: NewWorkflowVersion
    ): Effect.Effect<
      WrittenWorkflowVersion,
      | CheckerWriteForbidden
      | InvalidWorkflowDefinition
      | WorkflowNotFound
      | WorkflowNameTaken
      | WorkflowVersionConflict
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
  }
>()("kunkodo/workstream-coordinator/WorkflowStore") {
  static readonly layer = Layer.effect(
    WorkflowStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const feed = yield* ChangeFeed
      const ids = yield* IdGenerator
      const jiraSites = yield* JiraSites
      const { keyedForSession } = makeWrites("WorkflowStore", sql, feed)
      const appendChange = makeAppendChange(sql)
      const { isChecker } = makeEventRows(sql, appendChange, ids)
      const { requireVersion } = makeWorkflowRows(sql)

      const columns = sql`
        id, name, latest_version AS "latestVersion",
        created_at AS "createdAt", updated_at AS "updatedAt"
      `

      const findWorkflows = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Unknown,
        execute: () => sql`SELECT ${columns} FROM workflows ORDER BY name_key`
      })

      const findWorkflow = SqlSchema.findOneOption({
        Request: WorkflowId,
        Result: Workflow,
        execute: (id) => sql`SELECT ${columns} FROM workflows WHERE id = ${id}`
      })

      const findNamed = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ id: WorkflowId }),
        execute: (key) => sql`SELECT id FROM workflows WHERE name_key = ${key}`
      })

      const upsertWorkflow = SqlSchema.void({
        Request: Schema.Struct({ ...Workflow.fields, nameKey: Schema.String }),
        execute: (row) =>
          sql`
            INSERT INTO workflows (id, name, name_key, latest_version, created_at, updated_at)
            VALUES (${row.id}, ${row.name}, ${row.nameKey}, ${row.latestVersion},
                    ${row.createdAt}, ${row.updatedAt})
            ON CONFLICT (id) DO UPDATE
            SET name = excluded.name, name_key = excluded.name_key,
                latest_version = excluded.latest_version, updated_at = excluded.updated_at
          `
      })

      const insertVersion = SqlSchema.void({
        Request: Schema.Struct({
          workflowId: WorkflowId,
          number: WorkflowVersionNumber,
          version: StoredWorkflowVersion,
          cursor: ChangeCursor
        }),
        execute: ({ workflowId, number, version, cursor }) =>
          sql`
            INSERT INTO workflow_versions (workflow_id, version, version_json, cursor)
            VALUES (${workflowId}, ${number}, ${version}, ${cursor})
          `
      })

      const requireWorkflow = Effect.fnUntraced(function* (workflowId: WorkflowId) {
        const found = yield* findWorkflow(workflowId)
        if (Option.isNone(found)) return yield* new WorkflowNotFound({ workflowId })
        return found.value
      })

      const listWorkflows = findWorkflows(undefined).pipe(
        Effect.flatMap(readableRows("Workflow", Workflow)),
        Effect.catchTags(storeFailures("WorkflowStore.listWorkflows")),
        Effect.withSpan("WorkflowStore.listWorkflows")
      )

      const getWorkflow = Effect.fn("WorkflowStore.getWorkflow")(
        function* (workflowId: WorkflowId, version?: number) {
          const workflow = yield* requireWorkflow(workflowId)
          return {
            workflow,
            version: yield* requireVersion(workflowId, version ?? workflow.latestVersion)
          }
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("WorkflowStore.getWorkflow"))
      )

      const writeVersion = (from: ManagerWrite, input: NewWorkflowVersion) =>
        keyedForSession(
          "WriteWorkflowVersion",
          WrittenWorkflowVersion,
          from,
          input.session.id,
          Effect.gen(function* () {
            const { session, agent, versionOf } = input
            if (yield* isChecker(session.id)) {
              return yield* new CheckerWriteForbidden({ sessionId: session.id })
            }
            const definition = yield* readWorkflowDefinition(
              input.definition,
              yield* jiraSites.current
            )
            const { name } = definition
            const current =
              versionOf === undefined ? undefined : yield* requireWorkflow(versionOf.workflowId)
            if (current !== undefined && current.latestVersion !== versionOf?.basedOn) {
              return yield* new WorkflowVersionConflict({
                workflowId: current.id,
                latestVersion: current.latestVersion
              })
            }
            const named = yield* findNamed(workflowNameKey(name))
            if (Option.isSome(named) && named.value.id !== current?.id) {
              return yield* new WorkflowNameTaken({
                workflowName: name,
                workflowId: named.value.id
              })
            }
            const member = input.member === undefined ? undefined : yield* input.member
            const now = yield* Clock.currentTimeMillis
            const workflow: Workflow = {
              id: current?.id ?? (yield* ids.workflowId),
              name,
              latestVersion: (current?.latestVersion ?? 0) + 1,
              createdAt: current?.createdAt ?? now,
              updatedAt: now
            }
            const { change, cursor } = yield* appendChange(
              {
                type: "workflow_version",
                workflow,
                version: {
                  workflowId: workflow.id,
                  version: workflow.latestVersion,
                  author: { type: "agent", name: agent },
                  ...(member === undefined ? {} : { member }),
                  session,
                  createdAt: now,
                  body: { type: "data", definition }
                }
              },
              now
            )
            if (change.type !== "workflow_version") {
              return yield* Effect.die("The log changed the change's type")
            }
            // As it was stored: exactly what a reader of the log gets.
            yield* upsertWorkflow({ ...change.workflow, nameKey: workflowNameKey(name) })
            yield* insertVersion({
              workflowId: workflow.id,
              number: workflow.latestVersion,
              version: change.version,
              cursor
            })
            return { workflow: change.workflow, version: change.version, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkflowStore.WriteWorkflowVersion")))

      return WorkflowStore.of({ listWorkflows, getWorkflow, writeVersion })
    })
  )
}
