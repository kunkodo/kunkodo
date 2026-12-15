import { StoreError } from "@kunkodo/protocol"
import { Effect, type Schema } from "effect"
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
