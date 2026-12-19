import {
  createSQLiteCorePersistenceAdapter,
  DEFAULT_APPLIED_TX_PRUNE_MAX_AGE_SECONDS,
  DEFAULT_APPLIED_TX_PRUNE_MAX_ROWS,
  type PersistedCollectionMode,
  type PersistedCollectionPersistence,
  type PersistenceAdapter,
  SingleProcessCoordinator
} from "@tanstack/db-sqlite-persistence-core"
import { existsSync, renameSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { NodeSqliteDriver } from "./NodeSqliteDriver.ts"

/**
 * TanStack DB's SQLite store of the page's collections, in the main process
 * (client decisions 0002 and 0013): one file, over `node:sqlite`, with no
 * native module to build for Electron. The page reaches it through
 * `@tanstack/electron-db-sqlite-persistence`'s IPC.
 *
 * It is put together as `createNodeSQLitePersistence` puts together its own
 * over `better-sqlite3`: one adapter for each schema version and mismatch
 * policy, one coordinator for the single window. A collection whose schema
 * version changes starts again from an empty table, as the cache that it is.
 */
export const openCollectionStore = (filename: string) => {
  const { database, movedAside } = openOrReplace(filename)
  const driver = new NodeSqliteDriver(database)
  const coordinator = new SingleProcessCoordinator()
  const adapters = new Map<string, PersistenceAdapter>()
  const adapterFor = (mode: PersistedCollectionMode, schemaVersion: number | undefined) => {
    const schemaMismatchPolicy =
      mode === "sync-present" ? "sync-present-reset" : "sync-absent-error"
    const key = `${schemaMismatchPolicy}|${schemaVersion ?? "default"}`
    const existing = adapters.get(key)
    if (existing !== undefined) return existing
    const adapter = createSQLiteCorePersistenceAdapter({
      driver,
      schemaMismatchPolicy,
      appliedTxPruneMaxRows: DEFAULT_APPLIED_TX_PRUNE_MAX_ROWS,
      appliedTxPruneMaxAgeSeconds: DEFAULT_APPLIED_TX_PRUNE_MAX_AGE_SECONDS,
      ...(schemaVersion === undefined ? {} : { schemaVersion })
    })
    adapters.set(key, adapter)
    return adapter
  }
  const resolved = (mode: PersistedCollectionMode, schemaVersion: number | undefined) => ({
    adapter: adapterFor(mode, schemaVersion),
    coordinator
  })
  const persistence: PersistedCollectionPersistence = {
    ...resolved("sync-absent", undefined),
    resolvePersistenceForCollection: ({ mode, schemaVersion }) => resolved(mode, schemaVersion),
    resolvePersistenceForMode: (mode) => resolved(mode, undefined)
  }
  return {
    persistence,
    /** Where a file that was no database was moved, if one was. */
    movedAside,
    close: () => {
      if (database.isOpen) database.close()
    }
  }
}

/** Opens the file as a database, and reads it, so that one it is not fails here. */
const openDatabase = (filename: string) => {
  const database = new DatabaseSync(filename)
  try {
    database.prepare("PRAGMA schema_version").get()
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

/**
 * The cache's database. A file that is not one, as after a crash or a disk
 * fault, is moved aside, with its journal, and a new cache is made in its
 * place: everything in it can be fetched again. Should the new one fail too,
 * that is thrown.
 */
const openOrReplace = (filename: string) => {
  try {
    return { database: openDatabase(filename), movedAside: undefined }
  } catch {
    const movedAside = `${filename}.broken-${Date.now()}`
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      if (existsSync(filename + suffix)) renameSync(filename + suffix, movedAside + suffix)
    }
    return { database: openDatabase(filename), movedAside }
  }
}
