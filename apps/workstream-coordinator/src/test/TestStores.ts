import type { MachinePrincipal } from "@kunkodo/local-server"
import { type MachineId, type ManagerId, SessionId } from "@kunkodo/protocol"
import { Effect, Layer, type Schema } from "effect"
import { Migrator, type SqlClient } from "effect/sql"
import type { ManagerWrite } from "../Keyed.ts"
import { JiraSites } from "../JiraSites.ts"
import { migrationSteps, runMigrations } from "../migrations.ts"
import { StoresLive } from "../Stores.ts"
import { TeamStore } from "../TeamStore.ts"

/**
 * The stores on a migrated database of the given dialect (`Dialects.ts`),
 * with Jira sites of their own (none until a test or `ForgeTokens` publishes
 * some).
 */
export const storesOn = (client: Layer.Layer<SqlClient.SqlClient, unknown>) =>
  StoresLive.pipe(
    Layer.provideMerge(JiraSites.layer),
    Layer.provideMerge(Layer.effectDiscard(runMigrations)),
    Layer.provideMerge(client)
  )

/** A Coordinator as it was after the migration with this id. */
export const runMigrationsThrough = (last: number) =>
  Migrator.make({})({
    loader: Migrator.fromRecord(
      Object.fromEntries(
        Object.entries(migrationSteps).filter(([name]) => Number.parseInt(name, 10) <= last)
      )
    )
  })

/** A write of the Agent Manager's on a machine: the Coordinator's own unless one is named. */
export const managed = (key: string, machine: MachineId | null = null): ManagerWrite => ({
  key,
  machine,
  authorize: Effect.void
})

/** Another machine of the engineer's, enrolled under the label, which no other has. */
export const enrolledMachine = (label: string, managerId?: ManagerId) => enrol(label, { managerId })

/** The machine of a teammate of the engineer's, as its connection proves itself. */
export const teammate = Effect.fn("teammate")(function* (name: string, label: string) {
  const machineId = yield* enrol(label, { name })
  const credential = yield* (yield* TeamStore).credential(machineId)
  if (credential === undefined) return yield* Effect.die("The machine was not enrolled")
  return { type: "machine", machineId, memberId: credential.memberId } satisfies MachinePrincipal
})

const enrol = Effect.fn("enrol")(function* (
  label: string,
  { name, managerId }: { readonly name?: string; readonly managerId?: ManagerId | undefined }
) {
  const team = yield* TeamStore
  yield* team.initialize("Ada")
  const { code } = yield* team.invite({ type: "local" }, `invite ${label}`, name)
  if (code === undefined) return yield* Effect.die("The label was used before")
  const { machineId } = yield* team.enroll({
    code,
    label,
    ...(managerId === undefined ? {} : { managerId })
  })
  return machineId
})

let sessions = 0
/** A new session id: the Coordinator never checks that a session exists. */
export const newSessionId = () =>
  SessionId.make(`01a27717-87aa-7000-8000-${String(++sessions).padStart(12, "0")}`)

/** A definition of one agent step that the trigger starts, as an agent writes it. */
export const workflowDefinition = (
  name: string,
  trigger: Schema.JsonObject = { type: "event", kinds: ["forge_comment_added"] }
) => ({
  name,
  trigger,
  steps: [
    {
      id: "answer",
      type: "agent",
      agent: "claude",
      mode: "default",
      prompt: "Answer the comment.",
      session: "new"
    }
  ]
})
