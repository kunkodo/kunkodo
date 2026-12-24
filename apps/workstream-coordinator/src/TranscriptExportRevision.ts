import { Effect, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"

/** New updates get a revision even though uploads do not enter the change log. */
export const takeTranscriptExportRevision = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ revision: Schema.Natural }),
    execute: () => sql`
      UPDATE transcript_export_revision SET revision = revision + 1 RETURNING revision
    `
  })(undefined).pipe(Effect.catchTag("NoSuchElementError", Effect.die))
