import type { SQLiteDriver } from "@tanstack/db-sqlite-persistence-core"
import { AsyncLocalStorage } from "node:async_hooks"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"

/** As TanStack's driver for `better-sqlite3` sets them. */
const pragmas = ["journal_mode = WAL", "synchronous = NORMAL", "foreign_keys = ON"]

/**
 * TanStack DB's SQLite driver over Node's own `node:sqlite`, which the Node of
 * Electron 45 has, in place of `@tanstack/node-db-sqlite-persistence`'s
 * driver over the native `better-sqlite3` (client decision 0013's seam).
 *
 * It does what that driver does: one statement at a time, in order; a
 * transaction (`BEGIN IMMEDIATE`) holds the queue until it ends, and the
 * statements that its callback runs go straight to the database; a
 * transaction inside one is a savepoint, one at a time for each level.
 */
export class NodeSqliteDriver implements SQLiteDriver {
  private readonly inTransaction = new AsyncLocalStorage<Level>()
  private queue: Promise<unknown> = Promise.resolve()
  private savepoints = 0
  private readonly database: DatabaseSync

  constructor(database: DatabaseSync) {
    this.database = database
    for (const pragma of pragmas) database.exec(`PRAGMA ${pragma}`)
  }

  exec(sql: string): Promise<void> {
    return this.now(() => {
      this.database.exec(sql)
    })
  }

  query<T>(sql: string, params: ReadonlyArray<unknown> = []): Promise<ReadonlyArray<T>> {
    return this.now(() => this.database.prepare(sql).all(...bound(params)) as unknown as Array<T>)
  }

  run(sql: string, params: ReadonlyArray<unknown> = []): Promise<void> {
    return this.now(() => {
      this.database.prepare(sql).run(...bound(params))
    })
  }

  transaction<T>(fn: (driver: SQLiteDriver) => Promise<T>): Promise<T> {
    const outer = this.inTransaction.getStore()
    if (outer !== undefined) return outer.savepoint(() => this.savepoint(outer.depth, fn))
    return this.enqueue(async () => {
      this.database.exec("BEGIN IMMEDIATE")
      try {
        const result = await this.inTransaction.run(level(1), () => fn(this))
        this.database.exec("COMMIT")
        return result
      } catch (error) {
        if (this.database.isTransaction) this.database.exec("ROLLBACK")
        throw error
      }
    })
  }

  transactionWithDriver<T>(fn: (driver: SQLiteDriver) => Promise<T>): Promise<T> {
    return this.transaction(fn)
  }

  private async savepoint<T>(depth: number, fn: (driver: SQLiteDriver) => Promise<T>): Promise<T> {
    const name = `kunkodo_sp_${++this.savepoints}`
    this.database.exec(`SAVEPOINT ${name}`)
    try {
      const result = await this.inTransaction.run(level(depth + 1), () => fn(this))
      this.database.exec(`RELEASE SAVEPOINT ${name}`)
      return result
    } catch (error) {
      this.database.exec(`ROLLBACK TO SAVEPOINT ${name}`)
      this.database.exec(`RELEASE SAVEPOINT ${name}`)
      throw error
    }
  }

  /** Inside a transaction at once, as part of it; otherwise in its turn. */
  private now<T>(operation: () => T): Promise<T> {
    if (this.inTransaction.getStore() !== undefined) {
      try {
        return Promise.resolve(operation())
      } catch (error) {
        return Promise.reject(error)
      }
    }
    return this.enqueue(async () => operation())
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation)
    this.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }
}

/**
 * One level of a transaction. Savepoints are a stack on the connection, so
 * the transactions inside one level run one after another, never side by
 * side: two at once would release or roll back each other's savepoints.
 */
interface Level {
  readonly depth: number
  readonly savepoint: <T>(run: () => Promise<T>) => Promise<T>
}

const level = (depth: number): Level => {
  let queue: Promise<unknown> = Promise.resolve()
  return {
    depth,
    savepoint: (run) => {
      const next = queue.then(run, run)
      queue = next.then(
        () => undefined,
        () => undefined
      )
      return next
    }
  }
}

/** What `node:sqlite` binds: it refuses `undefined` and booleans, which SQLite stores as 1 and 0. */
const bound = (params: ReadonlyArray<unknown>): Array<SQLInputValue> =>
  params.map((value) => {
    if (value === undefined) return null
    if (typeof value === "boolean") return value ? 1 : 0
    return value as SQLInputValue
  })
