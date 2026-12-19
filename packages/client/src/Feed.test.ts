import { AgentManagerClient } from "./AgentManagerClient.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import { feed, type Batch } from "./Feed.ts"
import { fakeManager, offline, until } from "./test/FakeManager.ts"

type Row = { id: string; value?: number }
const snapshot: Batch<Row, number> = {
  rows: [{ id: "a", value: 1 }],
  position: 1,
  ready: true,
  snapshot: true
}

describe("feed", () => {
  it.effect(
    "retries failures and clean ends with increasing delays, then tears down a live source",
    () =>
      Effect.gen(function* () {
        const { runtime } = yield* fakeManager()
        const cursors: number[] = []
        let closed = false
        const { collection, state } = feed<
          Row,
          number,
          typeof AgentManagerClient.Service,
          AgentManagerClient
        >({
          service: AgentManagerClient,
          runtime,
          id: "sample",
          getKey: (row) => row.id,
          initial: 0,
          makeSource: () => (_, after) => {
            cursors.push(after)
            switch (cursors.length) {
              case 1:
                return Stream.concat(Stream.succeed(snapshot), Stream.fail(offline))
              case 2:
                return Stream.empty
              default:
                return Stream.concat(
                  Stream.succeed({
                    ...snapshot,
                    snapshot: false,
                    rows: [{ id: "a" }],
                    position: 2
                  }),
                  Stream.never
                ).pipe(
                  Stream.ensuring(
                    Effect.sync(() => {
                      closed = true
                    })
                  )
                )
            }
          }
        })
        collection.startSyncImmediate()
        yield* until(() => state.getSnapshot().status === "retrying")
        assert.deepEqual(collection.base.get("a"), { id: "a", value: 1 })
        yield* TestClock.adjust(249)
        assert.deepEqual(cursors, [0])
        yield* TestClock.adjust(1)
        assert.deepEqual(cursors, [0, 1])
        yield* TestClock.adjust(499)
        assert.lengthOf(cursors, 2)
        yield* TestClock.adjust(1)
        yield* until(() => state.getSnapshot().status === "live")
        assert.deepEqual(cursors, [0, 1, 1])
        assert.deepEqual(collection.base.get("a"), { id: "a" })
        assert.strictEqual(state.getSnapshot().position, 2)
        yield* Effect.tryPromise(() => collection.cleanup())
        yield* until(() => closed)
        assert.strictEqual(state.getSnapshot().status, "stopped")
      })
  )

  it.effect("publishes a position only after the receipt, and stops on a rejected commit", () =>
    Effect.gen(function* () {
      const { runtime } = yield* fakeManager()
      const batches = yield* Queue.unbounded<Batch<Row, number>>()
      const first = Promise.withResolvers<void>()
      const second = Promise.withResolvers<void>()
      let commits = 0
      const { collection, state } = feed<
        Row,
        number,
        typeof AgentManagerClient.Service,
        AgentManagerClient
      >({
        service: AgentManagerClient,
        runtime,
        wrap: (options) => ({
          ...options,
          sync: {
            ...options.sync,
            sync: (params) =>
              options.sync.sync({
                ...params,
                commit(signal) {
                  const receipt = params.commit(signal)
                  return Promise.resolve(receipt).then(() =>
                    ++commits === 1 ? first.promise : second.promise
                  )
                }
              })
          }
        }),
        id: "delay",
        getKey: (row) => row.id,
        initial: 0,
        makeSource: () => () => Stream.fromQueue(batches)
      })
      collection.startSyncImmediate()
      yield* Queue.offer(batches, snapshot)
      yield* until(() => commits === 1)
      assert.strictEqual(state.getSnapshot().position, 0)
      assert.strictEqual(collection.status, "loading")
      first.resolve()
      yield* until(() => state.getSnapshot().status === "live")
      assert.strictEqual(collection.status, "ready")
      yield* Queue.offer(batches, { ...snapshot, position: 2 })
      yield* until(() => commits === 2)
      second.reject(new Error("write failed"))
      yield* until(() => state.getSnapshot().status === "failed")
      assert.strictEqual(state.getSnapshot().position, 1)
      yield* Effect.tryPromise(() => collection.cleanup())
    })
  )
  it.effect("reloads after a rejected commit from a snapshot, not from its checkpoint", () =>
    Effect.gen(function* () {
      const { runtime } = yield* fakeManager()
      const seeds: unknown[] = []
      let commits = 0
      const { collection, state } = feed<
        Row,
        number,
        typeof AgentManagerClient.Service,
        AgentManagerClient
      >({
        service: AgentManagerClient,
        runtime,
        reloadOnCommitFailure: true,
        wrap: (options) => ({
          ...options,
          sync: {
            ...options.sync,
            sync: (params) =>
              options.sync.sync({
                ...params,
                commit(signal) {
                  const receipt = params.commit(signal)
                  // The second commit, the first of the second batch, fails
                  // after its checkpoint was set.
                  return Promise.resolve(receipt).then(() => {
                    if (++commits === 2) throw new Error("write failed")
                  })
                }
              })
          }
        }),
        id: "reload",
        getKey: (row) => row.id,
        initial: 0,
        makeSource: (seed) => {
          seeds.push(seed)
          return () =>
            seeds.length === 1
              ? Stream.concat(
                  Stream.make(snapshot, { ...snapshot, snapshot: false, position: 2 }),
                  Stream.never
                )
              : Stream.concat(Stream.succeed({ ...snapshot, position: 3 }), Stream.never)
        }
      })
      collection.startSyncImmediate()
      yield* until(() => state.getSnapshot().status === "failed")
      assert.deepEqual(seeds, [undefined])
      yield* TestClock.adjust(250)
      yield* until(() => state.getSnapshot().status === "live")
      // The rows and the checkpoint of the failed commit may disagree.
      assert.deepEqual(seeds, [undefined, undefined])
      assert.strictEqual(state.getSnapshot().position, 3)
      yield* Effect.tryPromise(() => collection.cleanup())
    })
  )
})

describe("persistence bridge", () => {
  it.effect("waits for the baseline and accepts only a consistent row set and checkpoint", () =>
    Effect.gen(function* () {
      const { runtime } = yield* fakeManager()
      const baseline = Promise.withResolvers<void>()
      let loads = 0
      let commits = 0
      const seeds: unknown[] = []
      const { collection } = feed<
        Row,
        number,
        typeof AgentManagerClient.Service,
        AgentManagerClient
      >({
        service: AgentManagerClient,
        runtime,
        wrap: (options) => ({
          ...options,
          sync: {
            ...options.sync,
            sync(params) {
              const { metadata } = params
              assert.isDefined(metadata)
              return options.sync.sync({
                ...params,
                metadata: {
                  ...metadata,
                  persistence: {
                    protocol: "@tanstack/db/sync-persistence",
                    version: 1,
                    hydrateBaseline() {
                      loads++
                      return baseline.promise
                    },
                    reserveCommitTurn() {},
                    scanPersistedRows: () => Promise.resolve([]),
                    resumeSnapshot: {
                      certify: () => Promise.resolve(),
                      getKeySetEvidence: () => ({
                        status: loads === 3 ? "incompatible" : "consistent"
                      }),
                      getSourceProgressCompatible: () => loads !== 4,
                      expectCurrentCommit() {
                        commits++
                      }
                    }
                  }
                }
              })
            }
          }
        }),
        id: "persisted",
        getKey: (row) => row.id,
        initial: 0,
        makeSource: (seed, rows) => {
          seeds.push(seed)
          if (seed !== undefined) assert.deepEqual([...rows], snapshot.rows)
          return () => Stream.concat(Stream.succeed(snapshot), Stream.never)
        }
      })
      collection.startSyncImmediate()
      yield* until(() => loads === 1)
      assert.isEmpty(seeds)
      baseline.resolve()
      yield* Effect.tryPromise(() => collection.preload())
      for (let run = 2; run <= 4; run++) yield* Effect.tryPromise(() => collection.reload())
      assert.deepEqual(seeds, [undefined, 1, undefined, undefined])
      assert.strictEqual(commits, 4)
      yield* Effect.tryPromise(() => collection.cleanup())
    })
  )
})
