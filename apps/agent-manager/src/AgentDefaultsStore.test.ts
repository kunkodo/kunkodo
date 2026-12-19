import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { Effect, Option } from "effect"
import { SqlClient } from "effect/sql"
import { AgentDefaultsStore } from "./AgentDefaultsStore.ts"
import { interleaved, storesAt, tempDataDir, TestStores } from "./test/TestStores.ts"

layer(TestStores, { buildPerTest: true })("AgentDefaultsStore", (it) => {
  it.effect("has no choice until the engineer makes one, for each agent on its own", () =>
    Effect.gen(function* () {
      const defaults = yield* AgentDefaultsStore
      assert.deepStrictEqual(yield* defaults.mode("claude"), Option.none())

      assert.strictEqual(yield* defaults.setMode("claude", "auto"), "auto")
      assert.deepStrictEqual(yield* defaults.mode("claude"), Option.some("auto"))
      assert.deepStrictEqual(yield* defaults.mode("codex"), Option.none())

      // The latest choice replaces the one before, and an agent of a later
      // version has a place too.
      assert.strictEqual(yield* defaults.setMode("claude", "plan"), "plan")
      yield* defaults.setMode("gemini", "careful")
      assert.deepStrictEqual(yield* defaults.mode("claude"), Option.some("plan"))
      assert.deepStrictEqual(yield* defaults.mode("gemini"), Option.some("careful"))
    })
  )

  it.effect("tells each of two writers what it stored itself", () =>
    Effect.gen(function* () {
      const defaults = yield* AgentDefaultsStore
      const modes = ["plan", "auto", "default", "acceptEdits"]
      const stored = yield* interleaved(modes.map((mode) => defaults.setMode("claude", mode)))
      assert.deepStrictEqual(stored, modes)
      assert.include(modes, Option.getOrUndefined(yield* defaults.mode("claude")))
    })
  )

  it.effect("fails with a StoreError when the database does, or the mode is empty", () =>
    Effect.gen(function* () {
      const defaults = yield* AgentDefaultsStore
      const sql = yield* SqlClient.SqlClient
      const empty = yield* Effect.flip(defaults.setMode("claude", ""))
      assert.strictEqual(
        empty.message,
        "AgentDefaultsStore.setMode: a value did not match its schema"
      )
      assert.deepStrictEqual(yield* defaults.mode("claude"), Option.none())

      yield* sql`ALTER TABLE agent_defaults RENAME TO gone`
      assert.strictEqual((yield* Effect.flip(defaults.mode("claude")))._tag, "StoreError")
      assert.strictEqual(
        (yield* Effect.flip(defaults.setMode("claude", "plan")))._tag,
        "StoreError"
      )
    })
  )
})

layer(NodeServices.layer)("AgentDefaultsStore on disk", (it) => {
  it.effect("keeps the choice when the Agent Manager starts again", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      yield* Effect.gen(function* () {
        const defaults = yield* AgentDefaultsStore
        yield* defaults.setMode("codex", "full-access")
      }).pipe(Effect.provide(storesAt(dataDir)))

      const kept = yield* Effect.gen(function* () {
        const defaults = yield* AgentDefaultsStore
        return yield* defaults.mode("codex")
      }).pipe(Effect.provide(storesAt(dataDir)))
      assert.deepStrictEqual(kept, Option.some("full-access"))
    })
  )
})
