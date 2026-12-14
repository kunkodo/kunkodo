import { Migrator } from "effect/sql"

/**
 * The Agent Manager's schema migrations, run in id order on startup. They
 * only go forward (decision 0020). There are none yet: add each one under
 * the next id, as `"0001_<name>": Effect.gen(…)`.
 */
export const migrations = Migrator.fromRecord({})
