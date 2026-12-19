import type { WrapCollection } from "@kunkodo/client"
import {
  type PersistedCollectionPersistence,
  persistedCollectionOptions
} from "@tanstack/db-sqlite-persistence-core"
import { cacheSchemaVersion } from "../shared/collections.ts"

/**
 * Keeps `@kunkodo/client`'s collections (projects, sessions and each
 * transcript, by their ids) in the main process's SQLite store, so that they
 * show at once and resume after the app is opened again.
 */
export const wrapWith =
  (persistence: PersistedCollectionPersistence): WrapCollection =>
  (options) =>
    persistedCollectionOptions({ ...options, persistence, schemaVersion: cacheSchemaVersion })
