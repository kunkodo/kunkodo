import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  EntryId,
  NotSessionWorkstream,
  StoreError,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { CheckerStore } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import type { PointerAction } from "./PointerActions.ts"
import { PointersLive } from "./Pointers.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"
import { workstreamOf } from "./test/StaleEntries.ts"
import { ended, logged, managerAt, newSession, quiet, startTurn } from "./test/TestManager.ts"
import { seedProject, seedSession, storesAt, tempDataDir, TestStores } from "./test/TestStores.ts"

const workstreamId = WorkstreamId.make("01a29999-ba48-73a4-a31e-00b154acfdc9")
const workstream = workstreamOf(workstreamId)
const movedTo = WorkstreamId.make("01a29999-ba48-73a4-a31e-00b154acfdd0")
const entryId = EntryId.make("01a29999-ba48-73a4-a31e-00b154acfdca")
const target = "https://github.com/team/repo/pull/12"

type Write = Parameters<NonNullable<ManagerHandlers["WriteSessionPointer"]>>[0]
const written = ({ session, entry, agent }: Write) => ({
  entry: {
    id: entryId,
    session,
    workstreamId,
    body: entry,
    author: { type: "agent" as const, name: agent },
    createdAt: 1
  },
  cursor: 1
})

const action = (id: string): PointerAction => ({
  toolCallId: ToolCallId.make(id),
  action: "commented",
  link: { kind: "pull-request", target }
})
const snapshot = { tree: null, head: null, logCursor: 10 }
const record = (
  store: typeof CheckerStore.Service,
  sessionId: Write["session"]["id"],
  turn: number,
  ...ids: string[]
) => store.recordTurn(sessionId, turn, snapshot, false, new Set(), ids.map(action))

it.effect("captures the turn's tool calls before idle and writes their session and turn", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const sent = yield* Deferred.make<Write>()
    const coordinator = fakeCoordinator(undefined, {
      FindSessionWorkstream: () => Effect.succeed({ workstream }),
      GetWorkstream: ({ sessionId }) =>
        Effect.succeed({
          workstream,
          sessions: [{ sessionId, workstreamId, attachedAt: 0 }]
        }),
      WriteSessionPointer: (write) => Deferred.succeed(sent, write).pipe(Effect.as(written(write)))
    })
    yield* Effect.gen(function* () {
      const session = yield* newSession()
      const agent = yield* startTurn(session.id)
      const toolCallId = ToolCallId.make("bash")
      agent.emit({
        type: "update",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          name: "Bash",
          status: "in_progress",
          rawInput: { command: "gh pr create" }
        }
      })
      agent.emit({
        type: "update",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          rawOutput: target
        }
      })
      assert.isTrue(Option.isNone(yield* Deferred.poll(sent)))
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      const store = yield* CheckerStore
      assert.deepStrictEqual(yield* store.snapshotRefs(session.id, "start"), {})
      assert.deepStrictEqual(yield* store.snapshotRefs(session.id, "turn:1"), {})
      const write = yield* Deferred.await(sent)
      assert.deepStrictEqual(write.session, { id: session.id, turn: 1 })
      assert.strictEqual(write.entry.toolCallId, toolCallId)
      assert.strictEqual(write.entry.action, "pull_request_opened")
      assert.strictEqual(write.entry.link.target, target)
      assert.strictEqual(write.workstreamId, workstreamId)
    }).pipe(
      Effect.provide(
        PointersLive.pipe(
          Layer.provideMerge(managerAt(dataDir, Effect.void, coordinator)),
          Layer.provide(coordinator)
        )
      )
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect(
  "keeps an unconfirmed body and destination through restart and sends the rest in order",
  () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const first = yield* Deferred.make<void>()
      const last = yield* Deferred.make<void>()
      const attempts: Write[] = []
      const committed = new Map<string, Write>()
      let finds = 0
      const Attachments = {
        FindSessionWorkstream: () =>
          Effect.sync(() => {
            finds++
            return { workstream }
          }),
        GetWorkstream: ({ sessionId }: { sessionId: Write["session"]["id"] }) =>
          Effect.succeed({ workstream, sessions: [{ sessionId, workstreamId, attachedAt: 0 }] })
      } satisfies ManagerHandlers
      const connection = fakeCoordinator(undefined, {
        ...Attachments,
        WriteSessionPointer: (write) =>
          Effect.gen(function* () {
            attempts.push(write)
            if (!committed.has(write.idempotencyKey)) committed.set(write.idempotencyKey, write)
            if (write.entry.toolCallId === "third") yield* Deferred.succeed(last, undefined)
            return written(write)
          })
      })
      const lostReply = Layer.effect(
        CoordinatorConnection,
        Effect.map(CoordinatorConnection, (service) => ({
          ...service,
          manager: (use) =>
            service
              .manager(use)
              .pipe(
                Effect.flatMap((value) =>
                  attempts.length === 1
                    ? Deferred.succeed(first, undefined).pipe(
                        Effect.andThen(
                          Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
                        )
                      )
                    : Effect.succeed(value)
                )
              )
        }))
      ).pipe(Layer.provide(connection))
      const worker = (layer: typeof connection) =>
        PointersLive.pipe(Layer.provide(layer), Layer.provideMerge(storesAt(dataDir)))
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        yield* record(store, session.id, 1, "first", "second")
        yield* record(store, session.id, 1, "duplicate boundary")
        yield* record(store, session.id, 2, "third")
        yield* Deferred.await(first)
        assert.deepStrictEqual(
          attempts.map(({ entry }) => entry.toolCallId),
          ["first"]
        )
      }).pipe(Effect.provide(worker(lostReply)))
      yield* Deferred.await(last).pipe(Effect.provide(worker(connection)))
      assert.deepStrictEqual(
        attempts.map(({ entry }) => entry.toolCallId),
        ["first", "first", "second", "third"]
      )
      assert.deepStrictEqual(attempts[0], attempts[1])
      assert.strictEqual(committed.size, 3)
      assert.strictEqual(finds, 2)
    }).pipe(Effect.provide(NodeServices.layer))
)

it.effect(
  "retries a session alone, drops a tool action after its bound workstream changes and ignores unattached sessions",
  () =>
    Effect.gen(function* () {
      const attempts: string[] = []
      const refused = yield* Deferred.make<void>()
      const other = yield* Deferred.make<void>()
      const last = yield* Deferred.make<void>()
      const store = yield* CheckerStore
      const project = yield* seedProject()
      const retrying = yield* seedSession(project.id)
      const ready = yield* seedSession(project.id)
      const unattached = yield* seedSession(project.id)
      let calls = 0
      const connection = fakeCoordinator(undefined, {
        FindSessionWorkstream: ({ sessionId }) =>
          Effect.sync(() => ({
            workstream:
              sessionId === unattached.id
                ? null
                : sessionId === retrying.id && calls > 0
                  ? workstreamOf(movedTo)
                  : workstream
          })),
        WriteSessionPointer: (write) =>
          Effect.gen(function* () {
            const id = write.entry.toolCallId
            attempts.push(id)
            if (id === "refused") {
              calls++
              if (calls === 1) return yield* new StoreError({ message: "Unavailable" })
              yield* Deferred.succeed(refused, undefined)
              assert.strictEqual(write.workstreamId, workstreamId)
              return yield* new NotSessionWorkstream({
                sessionId: write.session.id,
                workstreamId: write.workstreamId,
                current: movedTo
              })
            }
            if (id === "other") yield* Deferred.succeed(other, undefined)
            if (id === "last") yield* Deferred.succeed(last, undefined)
            return written(write)
          })
      })
      yield* record(store, retrying.id, 1, "refused", "last")
      yield* record(store, ready.id, 1, "other")
      yield* record(store, unattached.id, 1, "unattached")
      yield* Effect.gen(function* () {
        yield* Deferred.await(other)
        yield* quiet
        assert.deepStrictEqual(attempts.toSorted(), ["other", "refused"])
        yield* TestClock.adjust("1 second")
        yield* Deferred.await(refused)
        yield* Deferred.await(last)
        yield* quiet
        assert.deepStrictEqual(attempts.slice(-2), ["refused", "last"])
        assert.deepStrictEqual(yield* store.duePointers, [])
      }).pipe(Effect.provide(PointersLive.pipe(Layer.provide(connection))))
    }).pipe(Effect.provide(TestStores))
)
