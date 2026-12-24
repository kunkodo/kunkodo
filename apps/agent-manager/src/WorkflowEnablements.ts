import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"
import {
  ChooseWorkflowVersionInput,
  EnableWorkflowInput,
  EnablementId,
  IdempotencyKey,
  ManagerId,
  readWorkflowDefinition,
  savedDefinition,
  type WorkflowAlreadyEnabled,
  WorkflowEnablement,
  WorkflowId,
  WorkflowRequestError,
  WorkflowVersionNumber,
  WorkstreamId
} from "@kunkodo/protocol"
import { Context, Effect, Layer, Option, Schema, Semaphore } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import {
  CoordinatorConnection,
  CoordinatorConnectionError,
  coordinatorLogOf,
  type ManagerClient
} from "./CoordinatorConnection.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { followsEvents, laterDefinition, PinnedDefinition } from "./PinnedDefinition.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionStore } from "./SessionStore.ts"
import { storeFailures } from "./StoreFailure.ts"
import { WorkflowStore } from "./WorkflowStore.ts"

const EnablementJson = Schema.fromJsonString(WorkflowEnablement)
const Row = Schema.Struct({
  value: EnablementJson,
  definition: PinnedDefinition,
  revision: Schema.Natural,
  operation: Schema.Natural,
  followed: Schema.Literals([0, 1]),
  request_key: IdempotencyKey,
  request_version: WorkflowVersionNumber
})
export type EnablementRow = typeof Row.Type

const pageRows = 100

/** Whose enablement of the workflow stands in this one's way, for the engineer to read. */
const heldBy = ({ held }: WorkflowAlreadyEnabled) => {
  const { member, machine } = (held.find(({ replaceable }) => !replaceable) ?? held[0]).holder
  return `${member.name} has it enabled for this workstream already, on ${machine === undefined ? "the machine that runs the Coordinator" : machine}. Once it is disabled there, disable it here and enable it again.`
}

const problem = (message: string) => new WorkflowRequestError({ message })

const toPin = ({ value, operation }: Pick<EnablementRow, "value" | "operation">) => ({
  enablementId: value.id,
  workflowId: value.workflowId,
  workstreamId: value.workstreamId,
  version: value.version,
  operation,
  active: value.enabled
})

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const scope = yield* workflowCoordinatorScope
  const coordinator = yield* CoordinatorConnection
  const sessions = yield* SessionStore
  const projects = yield* ProjectStore
  const ids = yield* IdGenerator
  const managerId = ManagerId.make(yield* sessions.storeId)
  const storeId = scope === "" ? managerId : ManagerId.make(`${managerId}_${scope}`)
  const cursors = yield* CoordinatorEventStore
  const lock = yield* Semaphore.make(1)
  const signals = yield* WorkflowSignals
  const feed = yield* WorkflowStore

  const find = SqlSchema.findOneOption({
    Request: EnablementId,
    Result: Row,
    execute: (
      id
    ) => sql`SELECT value, definition, revision, operation, followed, request_key, request_version
      FROM workflow_enablements WHERE id = ${id} AND coordinator_scope = ${scope}`
  })
  const findKey = SqlSchema.findOneOption({
    Request: IdempotencyKey,
    Result: Row,
    execute: (
      key
    ) => sql`SELECT value, definition, revision, operation, followed, request_key, request_version
      FROM workflow_enablements WHERE request_key = ${key} AND coordinator_scope = ${scope}`
  })
  const all = SqlSchema.findAll({
    Request: Schema.Boolean,
    Result: Row,
    execute: (
      onlySyncing
    ) => sql`SELECT value, definition, revision, operation, followed, request_key, request_version
      FROM workflow_enablements WHERE coordinator_scope = ${scope} AND
      (${onlySyncing ? 1 : 0} = 0 OR json_extract(value, '$.syncing') = 1) ORDER BY id`
  })
  const write = SqlSchema.void({
    Request: Row,
    execute: ({
      value,
      definition,
      revision,
      operation,
      followed,
      request_key,
      request_version
    }) => sql`
      INSERT INTO workflow_enablements (id, value, definition, revision, operation, followed, request_key, request_version, coordinator_scope)
      VALUES (json_extract(${value}, '$.id'), ${value}, ${definition}, ${revision}, ${operation}, ${followed}, ${request_key}, ${request_version}, ${scope})
      ON CONFLICT (id) DO UPDATE SET value = excluded.value, definition = excluded.definition,
        revision = excluded.revision, operation = excluded.operation, followed = excluded.followed
    `
  })
  // Every change of an enablement is in the clients' feed, with the change.
  const save = Effect.fn("WorkflowEnablements.save")(function* (row: EnablementRow) {
    yield* write(row)
    yield* feed.publishEnablement(row.value)
    yield* feed.wake
  }, sql.withTransaction)
  const versionOf = Effect.fn("WorkflowEnablements.versionOf")(
    function* (workflowId: WorkflowId, version: number) {
      const result = yield* coordinator.manager((client) =>
        client.GetWorkflow({ workflowId, version })
      )
      const saved = savedDefinition(result.version.body)
      if (Option.isNone(saved)) return yield* problem(laterDefinition)
      const { hosts } = yield* coordinator.manager((client) => client.ListJiraSites())
      return {
        // As the Coordinator sent it: what this build does not know is refused by
        // name, never left out of what the engineer enables (0008).
        definition: yield* readWorkflowDefinition(saved.value, new Set(hosts)),
        version: result.version
      }
    },
    Effect.mapError((error) =>
      error._tag === "WorkflowRequestError"
        ? error
        : problem(
            error._tag === "InvalidWorkflowDefinition"
              ? error.problems.join(" ")
              : "That workflow version could not be read from the Coordinator."
          )
    )
  )

  const enable = Effect.fn("WorkflowEnablements.enable")(
    function* (input: typeof EnableWorkflowInput.Type) {
      const prior = yield* findKey(input.idempotencyKey)
      if (Option.isSome(prior)) {
        const { value, request_version } = prior.value
        if (
          value.workflowId !== input.workflowId ||
          value.projectId !== input.projectId ||
          value.workstreamId !== input.workstreamId ||
          request_version !== input.version
        )
          return yield* problem("This key was used to enable a different workflow.")
        return value
      }
      yield* projects
        .get(input.projectId)
        .pipe(
          Effect.catchTag("ProjectNotFound", () =>
            Effect.fail(problem("That project is no longer registered on this Agent Manager."))
          )
        )
      const { definition, version } = yield* versionOf(input.workflowId, input.version)
      yield* coordinator
        .manager((client) =>
          client.GetWorkstream({
            sessionId: version.session.id,
            workstreamId: input.workstreamId
          })
        )
        .pipe(
          Effect.mapError(() => problem("That workstream could not be read from the Coordinator."))
        )
      const rows = yield* all(false)
      if (
        rows.some(
          ({ value }) =>
            value.enabled &&
            value.workflowId === input.workflowId &&
            value.workstreamId === input.workstreamId
        )
      )
        return yield* problem("That workflow is already enabled for this workstream.")
      const value: WorkflowEnablement = {
        id: yield* ids.enablementId,
        workflowId: input.workflowId,
        workflowName: definition.name,
        projectId: input.projectId,
        workstreamId: input.workstreamId,
        version: input.version,
        enabled: true,
        syncing: definition.trigger.type === "event",
        declinedVersion: null
      }
      yield* save({
        value,
        definition,
        revision: 0,
        operation: 1,
        followed: 0,
        request_key: input.idempotencyKey,
        request_version: input.version
      })
      return value
    },
    lock.withPermits(1),
    Effect.tap(() => signals.changed.open),
    Effect.catchTags(storeFailures("WorkflowEnablements.enable"))
  )

  const get = Effect.fn("WorkflowEnablements.get")(
    function* (id: EnablementId) {
      const found = yield* find(id)
      if (Option.isNone(found))
        return yield* problem("That workflow enablement could not be found.")
      return found.value
    },
    Effect.catchTags(storeFailures("WorkflowEnablements.get"))
  )

  const disable = Effect.fn("WorkflowEnablements.disable")(
    function* (id: EnablementId) {
      const row = yield* get(id)
      if (!row.value.enabled) return row.value
      const { syncError: _, ...rest } = row.value
      const value = { ...rest, enabled: false, syncing: true }
      // Stop accepting triggers immediately. From here on it only ends: a
      // subscription whose answer was lost is never asked for again. Had it been
      // made, the end is refused with its revision and sent again from there.
      yield* save({ ...row, value, operation: row.operation + 1 })
      return value
    },
    lock.withPermits(1),
    Effect.tap(() => signals.changed.open),
    Effect.catchTags(storeFailures("WorkflowEnablements.disable"))
  )

  const chooseVersion = Effect.fn("WorkflowEnablements.chooseVersion")(
    function* (input: typeof ChooseWorkflowVersionInput.Type) {
      const row = yield* get(input.enablementId)
      const { value } = row
      if (!value.enabled) return yield* problem("That workflow has been disabled.")
      if (input.accept && value.syncError !== undefined)
        return yield* problem(
          "The Coordinator refused this enablement. Disable the workflow, and enable it again."
        )
      if (input.accept && value.version === input.version) return value
      if (value.version !== input.expectedVersion || input.version <= value.version)
        return yield* problem(
          "The workflow's enabled version has changed. Review the new choice first."
        )
      if (value.syncing)
        return yield* problem(
          "Wait for the Coordinator to confirm the previous subscription change."
        )
      // One that cannot run here can still be declined.
      const definition = input.accept
        ? (yield* versionOf(value.workflowId, input.version)).definition
        : undefined
      const { syncError: _, ...rest } = value
      const updated =
        definition !== undefined
          ? {
              ...rest,
              version: input.version,
              workflowName: definition.name,
              declinedVersion: null,
              syncing: row.followed === 1 || definition.trigger.type === "event"
            }
          : { ...value, declinedVersion: Math.max(value.declinedVersion ?? 0, input.version) }
      yield* save({
        ...row,
        value: updated,
        definition: definition ?? row.definition,
        operation: row.operation + 1
      })
      return updated
    },
    lock.withPermits(1),
    Effect.tap(() => signals.changed.open),
    Effect.catchTags(storeFailures("WorkflowEnablements.chooseVersion"))
  )

  const confirm = Effect.fn("WorkflowEnablements.confirm")(
    function* (row: EnablementRow) {
      const { value, revision, operation, definition } = row
      const fields = {
        managerId,
        enablementId: value.id,
        workflowId: value.workflowId,
        expectedRevision: revision,
        idempotencyKey: `${value.enabled ? "subscription" : "disabled"}:${operation}:${revision}`
      }
      const following = value.enabled && followsEvents(definition)
      const apply = (confirmedRevision: number, followed: 0 | 1) =>
        save({
          ...row,
          value: { ...value, syncing: false },
          revision: confirmedRevision,
          followed
        })
      // The Coordinator said no, and nothing changed there: the engineer is
      // told why.
      const refused = (syncError: string) =>
        save({ ...row, value: { ...value, syncing: false, syncError } }).pipe(
          Effect.as(Option.none())
        )
      const follow = (
        client: ManagerClient,
        replaces: ReadonlyArray<EnablementId> = []
      ): ReturnType<ManagerClient["SubscribeWorkflow"]> =>
        client
          .SubscribeWorkflow({
            ...fields,
            version: value.version,
            workstreamId: value.workstreamId,
            ...(replaces.length === 0 ? {} : { replaces })
          })
          .pipe(
            // This Agent Manager enables a workflow for a workstream once. So
            // another of this machine's is one it disabled, or one that was left
            // when its database was made anew. What is there can have changed by
            // the time it is named, and is then named again as it is.
            Effect.catchTag("WorkflowAlreadyEnabled", (error) =>
              error.held.every(({ replaceable }) => replaceable)
                ? follow(
                    client,
                    error.held.map(({ enablementId }) => enablementId)
                  )
                : Effect.fail(error)
            )
          )
      const change = (client: ManagerClient) =>
        following
          ? follow(client)
          : client.EndWorkflowSubscription({
              ...fields,
              reason: value.enabled ? "workflow_moved" : "workflow_disabled"
            })
      // The answer's cursor is of the log that the same connection names.
      const result = yield* coordinator
        .manager((client) =>
          Effect.gen(function* () {
            const before = yield* cursors.cursors("workflows")
            const log = yield* coordinatorLogOf(client)
            // Before the answer's position is kept, which can be past the log's
            // end as it is now and would hide that it went back.
            yield* cursors.checkEnd("workflows", log, before.get(log.id))
            const { revision: confirmed, cursor } = yield* change(client)
            return { logId: log.id, revision: confirmed, cursor }
          })
        )
        .pipe(
          Effect.asSome,
          Effect.catchTags({
            EnablementDisabled: () =>
              save({
                ...row,
                value: { ...value, syncing: false, enabled: false },
                followed: 0
              }).pipe(Effect.as(Option.none())),
            WorkstreamNotFound: () => refused("The Coordinator could not find the workstream."),
            WorkflowAlreadyEnabled: (error) => refused(heldBy(error))
          }),
          Effect.catchTag("EnablementRevisionConflict", (conflict) =>
            save({ ...row, revision: conflict.revision }).pipe(Effect.as(Option.none()))
          ),
          // One that this machine has no more, as once it was enrolled anew, is
          // not its to end, now or later.
          Effect.catchTag("EnablementMismatch", (error) =>
            Effect.gen(function* () {
              if (value.enabled) return yield* error
              yield* apply(revision, 0)
              return Option.none()
            })
          )
        )
      if (Option.isNone(result)) return
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const { logId, revision: confirmedRevision, cursor } = result.value
          yield* apply(confirmedRevision, following ? 1 : 0)
          if (!following || cursor === null) return
          // All enablements share the reader. A reply that was lost can give
          // a subscription from before the cursor, with events already
          // recorded for it: read on from there. What was delivered since is
          // no longer pending, so it does not come again.
          yield* cursors.moveBack("workflows", logId, cursor)
        })
      )
    },
    Effect.catchDefect(() => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" })))
  )

  const unreported = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ value: EnablementJson, operation: Schema.Natural }),
    execute: () => sql`
      SELECT value, operation FROM workflow_enablements
      WHERE coordinator_scope = ${scope} AND exported < operation
      ORDER BY rowid LIMIT ${pageRows}
    `
  })

  const exportPins = Effect.fn("WorkflowEnablements.exportPins")(
    function* () {
      const pending = yield* unreported(undefined)
      if (pending.length === 0) return false
      return yield* coordinator
        .manager((client) =>
          Effect.gen(function* () {
            if ((yield* client.Health()).workflowExportPins !== true) return false
            for (const { value, operation } of pending) {
              yield* client.ReportWorkflowExportPin(toPin({ value, operation }))
              yield* sql`
              UPDATE workflow_enablements SET exported = ${operation}
              WHERE id = ${value.id} AND operation = ${operation}
            `
            }
            return pending.length === pageRows
          })
        )
        .pipe(
          // The connection callback has no service requirements, and its SQL
          // errors still belong to this store.
          Effect.catchDefect(() =>
            Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
          )
        )
    },
    Effect.catchTags(storeFailures("WorkflowEnablements.exportPins"))
  )

  const sync = Effect.fn("WorkflowEnablements.sync")(
    function* () {
      let retry = false
      for (const row of yield* all(true)) {
        yield* lock
          .withPermit(
            Effect.gen(function* () {
              const current = yield* get(row.value.id)
              if (current.value.syncing) {
                yield* confirm(current)
                retry ||= (yield* get(row.value.id)).value.syncing
              }
            })
          )
          .pipe(
            Effect.catch((error) => {
              retry = true
              return Effect.logDebug(
                "Workflow subscription confirmation is pending",
                row.value.id,
                error._tag
              )
            })
          )
      }
      const morePins = yield* exportPins().pipe(
        Effect.catch((error) =>
          Effect.logDebug("Workflow export index will retry", error._tag).pipe(Effect.as(true))
        )
      )
      return retry || morePins
    },
    Effect.catchTags(storeFailures("WorkflowEnablements.sync"))
  )

  const listPage = SqlSchema.findAll({
    Request: Schema.Struct({ after: Schema.Natural, includeDisabled: Schema.Boolean }),
    Result: Schema.Struct({ cursor: Schema.Natural, value: EnablementJson }),
    execute: ({ after, includeDisabled }) => sql`
      SELECT rowid AS cursor, value FROM workflow_enablements
      WHERE rowid > ${after} AND coordinator_scope = ${scope} AND
        (${includeDisabled ? 1 : 0} = 1 OR json_extract(value, '$.enabled') = 1)
      ORDER BY rowid LIMIT ${pageRows}
    `
  })
  const list = Effect.fn("WorkflowEnablements.list")(
    function* ({
      after = 0,
      includeDisabled = false
    }: {
      after?: number
      includeDisabled?: boolean
    }) {
      const rows = yield* listPage({ after, includeDisabled })
      return {
        enablements: rows.map(({ value }) => value),
        position: { storeId, cursor: yield* feed.headCursor },
        next: rows.length === pageRows ? rows.at(-1)!.cursor : null
      }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowEnablements.list"))
  )

  const soloPins = SqlSchema.findAll({
    Request: Schema.Struct({ workstreamId: WorkstreamId, after: Schema.Natural }),
    Result: Schema.Struct({
      cursor: Schema.Natural,
      value: EnablementJson,
      operation: Schema.Natural
    }),
    execute: ({ workstreamId, after }) => sql`
      SELECT rowid AS cursor, value, operation FROM workflow_enablements
      WHERE coordinator_scope = '' AND json_extract(value, '$.workstreamId') = ${workstreamId}
        AND rowid > ${after}
      ORDER BY rowid LIMIT ${pageRows}
    `
  })
  const listSoloPins = Effect.fn("WorkflowEnablements.listSoloPins")(
    function* ({
      workstreamId,
      after = 0
    }: {
      readonly workstreamId: WorkstreamId
      readonly after?: number
    }) {
      const rows = yield* soloPins({ workstreamId, after })
      const last = rows.length === pageRows ? rows.at(-1) : undefined
      return { pins: rows.map(toPin), ...(last === undefined ? {} : { next: last.cursor }) }
    },
    Effect.catchTags(storeFailures("WorkflowEnablements.listSoloPins"))
  )

  /** An enablement as a client is answered: with the feed's position when it was read. */
  const answer = Effect.fn("WorkflowEnablements.answer")(
    function* (id: EnablementId) {
      const { value } = yield* get(id)
      const position = { storeId, cursor: yield* feed.headCursor }
      return { enablement: value, position }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowEnablements.answer"))
  )

  return {
    managerId,
    storeId,
    enable,
    disable,
    chooseVersion,
    get,
    sync,
    listSoloPins,
    withLock: lock.withPermits(1),
    find: (id: EnablementId) =>
      find(id).pipe(Effect.catchTags(storeFailures("WorkflowEnablements.find"))),
    list,
    answer
  }
})

export class WorkflowEnablements extends Context.Service<
  WorkflowEnablements,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowEnablements") {
  static readonly layer = Layer.effect(this, make)
}
