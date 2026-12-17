// The cache of the page's collections, end to end in one process: TanStack's
// real persistence core over `node:sqlite` in a temporary file, reached
// through the Electron package's IPC bridge, as the page reaches it. The one
// real database of these tests, since the seam is the database.
import { assert, describe, it } from "@effect/vitest"
import { createCollection, type SyncConfig } from "@tanstack/db"
import { exposeElectronSQLitePersistence } from "@tanstack/electron-db-sqlite-persistence/main"
import { createElectronSQLitePersistence } from "@tanstack/electron-db-sqlite-persistence/renderer"
import { Effect } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { temporaryFolder } from "../test/TempFolder.ts"
import { wrapWith } from "../renderer/wrapCollection.ts"
import { channels } from "../shared/channels.ts"
import { fakeIpcMain } from "../test/FakeIpcMain.ts"
import { openCollectionStore } from "./CollectionStore.ts"
import { fromAppOnly } from "./DesktopIpc.ts"

interface Row {
  readonly id: string
  readonly title: string
}

/** The store in "main", and the page's side of it, over a fake IPC that takes only what the app's page may ask. */
const bridged = (filename: string) => {
  const store = openCollectionStore(filename)
  const ipc = fakeIpcMain()
  const dispose = exposeElectronSQLitePersistence({
    persistence: store.persistence,
    ipcMain: fromAppOnly(ipc.ipc),
    channel: channels.persistence
  })
  const persistence = createElectronSQLitePersistence({
    channel: channels.persistence,
    // Through a copy, as Electron's IPC sends one.
    invoke: (channel, request) =>
      ipc.invoke("kunkodo://app/", channel, structuredClone(request)) as never
  })
  return {
    wrap: wrapWith(persistence),
    close: () => {
      dispose()
      store.close()
    }
  }
}

/** A collection as `@kunkodo/client` makes one: rows and their checkpoint in one commit. */
const sessions = (wrap: ReturnType<typeof bridged>["wrap"], rows: ReadonlyArray<Row>) => {
  const seen: { position?: unknown; persistence?: boolean } = {}
  const sync: SyncConfig<Row, string>["sync"] = (params) => {
    void (async () => {
      const persistence = params.metadata?.persistence
      seen.persistence = persistence !== undefined
      await persistence?.hydrateBaseline()
      seen.position = params.metadata?.collection.get("kunkodo.position")
      if (rows.length > 0) {
        params.begin()
        persistence?.resumeSnapshot.expectCurrentCommit()
        for (const row of rows) params.write({ type: "insert", value: row })
        params.metadata?.collection.set("kunkodo.position", rows.length)
        const receipt = params.commit()
        if (receipt !== true) await receipt
      }
      params.markReady()
    })()
  }
  const collection = createCollection(
    wrap({ id: "sessions", getKey: (row: Row) => row.id, sync: { rowUpdateMode: "full", sync } })
  )
  return { collection, seen }
}

describe("openCollectionStore", () => {
  it.live("keeps the rows and their checkpoint, and gives both back after a restart", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      const filename = join(folder, "collections.sqlite")

      const first = bridged(filename)
      const before = sessions(first.wrap, [
        { id: "a", title: "First" },
        { id: "b", title: "Second" }
      ])
      yield* Effect.promise(() => before.collection.preload())
      assert.isTrue(before.seen.persistence)
      assert.isUndefined(before.seen.position)
      assert.strictEqual(before.collection.size, 2)
      yield* Effect.promise(() => before.collection.cleanup())
      first.close()

      // The app is opened again: the rows are there before anything is fetched.
      const second = bridged(filename)
      const after = sessions(second.wrap, [])
      yield* Effect.promise(() => after.collection.preload())
      assert.strictEqual(after.seen.position, 2)
      assert.deepStrictEqual([...after.collection.values()].map((row) => row.title).toSorted(), [
        "First",
        "Second"
      ])
      yield* Effect.promise(() => after.collection.cleanup())
      second.close()
    })
  )

  it.live("moves aside a file that is no database, and starts a new cache in its place", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      const filename = join(folder, "collections.sqlite")
      writeFileSync(filename, "this is not a database, but it is long enough to look like one")

      const store = openCollectionStore(filename)
      assert.isDefined(store.movedAside)
      assert.strictEqual(
        readFileSync(store.movedAside!, "utf8"),
        "this is not a database, but it is long enough to look like one"
      )
      store.close()

      // The new one works as a cache.
      const opened = bridged(filename)
      const written = sessions(opened.wrap, [{ id: "a", title: "First" }])
      yield* Effect.promise(() => written.collection.preload())
      assert.strictEqual(written.collection.size, 1)
      yield* Effect.promise(() => written.collection.cleanup())
      opened.close()
      const again = openCollectionStore(filename)
      assert.isUndefined(again.movedAside)
      again.close()
    })
  )
})
