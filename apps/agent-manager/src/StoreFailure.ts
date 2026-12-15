import { StoreError } from "@kunkodo/protocol"
import { Array, Effect, Option, Schema } from "effect"
import type { SqlError } from "effect/sql"

const fail = (operation: string, problem: string, cause: unknown) => {
  const message = `${operation}: ${problem}`
  // The cause stays in this process's log. `StoreError` crosses to clients,
  // so it carries only the operation and the kind of failure.
  return Effect.logError(message, cause).pipe(
    Effect.andThen(Effect.fail(new StoreError({ message })))
  )
}

/**
 * Handlers for `Effect.catchTags` that turn a store operation's database and
 * schema failures into the protocol's `StoreError`, so no store method fails
 * with a `SqlError` or a `SchemaError`, and none of them is a defect.
 *
 * A `SchemaError` here means a stored row no longer matches its schema, or a
 * caller passed a value its schema rejects.
 */
export const storeFailures = (operation: string) => ({
  SqlError: (error: SqlError.SqlError) =>
    fail(operation, `database error (${error.reason._tag})`, error),
  SchemaError: (error: Schema.SchemaError) =>
    fail(operation, "a value did not match its schema", error)
})

const RowId = Schema.Struct({ id: Schema.String })

/**
 * Decodes a list query's rows one by one, and leaves out those that cannot be
 * read, so that one corrupt row does not hide the others or stop recovery at
 * startup. Only the row's id is logged, never its content.
 */
export const readableRows =
  <A, I>(what: string, schema: Schema.Codec<A, I>) =>
  (rows: ReadonlyArray<unknown>) =>
    Effect.forEach(rows, (row) =>
      Schema.decodeUnknownEffect(schema)(row).pipe(
        Effect.asSome,
        Effect.catchTag("SchemaError", () => {
          const id = Schema.is(RowId)(row) ? row.id : "with no id"
          return Effect.logError(
            `${what} ${id} could not be read, and was left out of a list`
          ).pipe(Effect.as(Option.none<A>()))
        })
      )
    ).pipe(Effect.map(Array.getSomes))
