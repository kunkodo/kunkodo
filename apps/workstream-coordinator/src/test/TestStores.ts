import { SessionId } from "@kunkodo/protocol"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { JiraSites } from "../JiraSites.ts"
import { runMigrations } from "../migrations.ts"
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

let sessions = 0
/** A new session id: the Coordinator never checks that a session exists. */
export const newSessionId = () =>
  SessionId.make(`01a27717-87aa-7000-8000-${String(++sessions).padStart(12, "0")}`)
