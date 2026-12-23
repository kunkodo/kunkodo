import { SessionId } from "@kunkodo/protocol"
import { Layer, type Schema } from "effect"
import { Migrator, type SqlClient } from "effect/sql"
import { JiraSites } from "../JiraSites.ts"
import { migrationSteps, runMigrations } from "../migrations.ts"
import { StoresLive } from "../Stores.ts"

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
