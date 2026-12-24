import { assert, describe, it } from "@effect/vitest"
import {
  ChangeLogId,
  EntryId,
  MachineId,
  type AgentEvent,
  WorkstreamId,
  SessionClosed,
  SessionNotFound,
  SessionNotOnMachine,
  PermissionAlreadyAnswered,
  InvalidQuestionAnswer,
  SessionId,
  type Project,
  type SessionListCursor,
  type SessionListUpdate,
  type SessionUpdateEnvelope,
  type StoreError
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Queue, Redacted, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { Connection } from "./AgentManagerClient.ts"
import { FeedUnavailable, type WrapCollection } from "./Feed.ts"
import { RetryNow } from "./RetryNow.ts"
import { createClient, withPendingAnswer, PromptFailed } from "./Client.ts"
import {
  coordinatorLog,
  coordinatorLayerWith,
  idleCoordinatorLayer
} from "./test/FakeCoordinator.ts"
import { fakeLayer, fakeManager, offline, projectId, summary, until } from "./test/FakeManager.ts"
import {
  event,
  idle,
  piece,
  sessionId,
  text,
  userId,
  permission,
  question
} from "./test/Updates.ts"

// The Coordinator every host gives; these tests leave it idle.
const coordinator = { url: "ws://127.0.0.1:7430/rpc/client", token: Redacted.make("fake") }

// Never called: the typecheck refuses it.
const withoutCoordinator = () =>
  // @ts-expect-error: a client with no Coordinator is not one any host makes
  createClient({ url: "ws://127.0.0.1:7420/rpc", token: Redacted.make("fake") })

it.effect("times out a hung checker settings save so the queued save can proceed", () =>
  Effect.gen(function* () {
    const patches: unknown[] = []
    const { client } = yield* fakeManager({
      SetCheckerSettings: (change) => {
        patches.push(change)
        return change.enabled ? Effect.never : Effect.succeed({ enabled: false, rules: "Next" })
      }
    })
    const first = yield* Effect.forkChild(
      Effect.tryPromise(() =>
        client.setCheckerSettings({
          idempotencyKey: "hung",
          change: { enabled: true }
        })
      )
    )
    yield* until(() => patches.length === 1)
    const second = yield* Effect.forkChild(
      Effect.tryPromise(() =>
        client.setCheckerSettings({
          idempotencyKey: "next",
          change: { rules: "Next" }
        })
      )
    )
    yield* until(() => client.checkerSettings.getSnapshot().save?.input.idempotencyKey === "next")
    assert.deepStrictEqual(patches, [{ enabled: true }])
    yield* TestClock.adjust("15 seconds")
    yield* until(() => patches.length === 2)
    assert.deepInclude(yield* Fiber.join(first), { status: "sent-but-unconfirmed" })
    assert.deepInclude(yield* Fiber.join(second), { status: "confirmed" })
    assert.deepStrictEqual(client.checkerSettings.getSnapshot().settings, {
      enabled: false,
      rules: "Next"
    })
  })
)

it.effect("keeps own-machine session access unknown while the list loads", () =>
  Effect.gen(function* () {
    const caughtUp = yield* Deferred.make<void>()
    const manager = yield* fakeLayer({
      SessionListUpdates: () =>
        Stream.unwrap(
          Effect.as(
            Deferred.await(caughtUp),
            Stream.concat(Stream.succeed(listReady("local")), Stream.never)
          )
        )
    })
    const log = coordinatorLog()
    const attachment = {
      sessionId,
      workstreamId: WorkstreamId.make("01960000-1111-7111-8111-111111111104"),
      attachedAt: 1
    }
    log.append({ type: "session_attached", attachment })
    const client = createClient(
      { url: "ws://127.0.0.1:7420/rpc", token: Redacted.make("fake"), coordinator },
      undefined,
      () => manager,
      () => coordinatorLayerWith({ ReadChanges: log.read, Changes: log.changes })
    )
    yield* Effect.addFinalizer(() => Effect.promise(client.dispose))
    client.coordinator.start()
    client.sessions.startSyncImmediate()
    yield* until(() => client.coordinator.attachmentState.getSnapshot().status === "live")
    assert.strictEqual(client.coordinator.sessionOwnership(attachment).readOnly, "unknown")
    const changes: boolean[] = []
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        client.coordinator.ownershipState.subscribe(() => {
          changes.push(client.coordinator.ownershipState.getSnapshot().localSessionsReady)
        })
      ),
      (unsubscribe) => Effect.sync(unsubscribe)
    )
    yield* Deferred.succeed(caughtUp, undefined)
    yield* until(() => changes.includes(true))
    assert.strictEqual(client.coordinator.sessionOwnership(attachment).readOnly, true)
  })
)

it.effect("refuses attach and detach when the local manager says the session is missing", () =>
  Effect.gen(function* () {
    const manager = yield* fakeLayer({
      GetSession: ({ sessionId: id }) => Effect.fail(new SessionNotFound({ sessionId: id }))
    })
    const log = coordinatorLog()
    const workstreamId = WorkstreamId.make("01960000-1111-7111-8111-111111111104")
    log.append({ type: "session_attached", attachment: { sessionId, workstreamId, attachedAt: 1 } })
    const client = createClient(
      { url: "ws://127.0.0.1:7420/rpc", token: Redacted.make("fake"), coordinator },
      undefined,
      () => manager,
      () => coordinatorLayerWith({ ReadChanges: log.read, Changes: log.changes })
    )
    yield* Effect.addFinalizer(() => Effect.promise(client.dispose))
    client.coordinator.start()
    yield* until(() => client.coordinator.attachmentState.getSnapshot().status === "live")
    const input = { sessionId, idempotencyKey: "missing" }
    const attach = yield* Effect.promise(() =>
      client.coordinator.attachSession({ ...input, workstreamId }).catch((error: unknown) => error)
    )
    const detach = yield* Effect.promise(() =>
      client.coordinator.detachSession(input).catch((error: unknown) => error)
    )
    assert.instanceOf(attach, SessionNotOnMachine)
    assert.instanceOf(detach, SessionNotOnMachine)
  })
)

it.effect("keeps a local session writable after this machine enrols again", () =>
  Effect.gen(function* () {
    const log = coordinatorLog()
    const workstreamId = WorkstreamId.make("01960000-1111-7111-8111-111111111104")
    const machineId = MachineId.make("01960000-1111-7111-8111-111111111105")
    const earlier = MachineId.make("01960000-1111-7111-8111-111111111106")
    const attachment = { sessionId, workstreamId, attachedAt: 1, machineId: earlier }
    log.append({ type: "session_attached", attachment })
    const manager = yield* fakeLayer({
      GetSession: () => Effect.succeed({ ...summary, headCursor: 0 }),
      SessionListUpdates: () =>
        Stream.concat(
          Stream.fromIterable<SessionListUpdate>([
            { type: "session", revision: 1, session: summary },
            { type: "caught_up", snapshot: true, cursor: { storeId: "local", revision: 1 } }
          ]),
          Stream.never
        )
    })
    let attaches = 0
    let detaches = 0
    const client = createClient(
      {
        url: "ws://127.0.0.1:7420/rpc",
        token: Redacted.make("fake"),
        coordinator: {
          ...coordinator,
          target: { address: "http://127.0.0.1:7430", machineId }
        }
      },
      undefined,
      () => manager,
      () =>
        coordinatorLayerWith({
          ReadChanges: log.read,
          Changes: log.changes,
          AttachSession: () =>
            Effect.sync(() => {
              attaches++
              return { attachment, cursor: log.append({ type: "session_attached", attachment }) }
            }),
          DetachSession: () =>
            Effect.sync(() => {
              detaches++
              return { cursor: log.append({ type: "session_detached", sessionId, workstreamId }) }
            })
        })
    )
    yield* Effect.addFinalizer(() => Effect.promise(client.dispose))
    client.coordinator.start()
    client.sessions.startSyncImmediate()
    yield* until(
      () =>
        client.listState.getSnapshot().status === "live" &&
        client.coordinator.attachmentState.getSnapshot().status === "live"
    )
    assert.isFalse(client.coordinator.sessionOwnership(attachment).readOnly)
    assert.isTrue(client.coordinator.canAttachSession(sessionId))
    const attached = yield* Effect.tryPromise(() =>
      client.coordinator.attachSession({ sessionId, workstreamId, idempotencyKey: "move" })
    )
    const detached = yield* Effect.tryPromise(() =>
      client.coordinator.detachSession({ sessionId, idempotencyKey: "detach" })
    )
    assert.strictEqual(attached.confirmation, "confirmed")
    assert.strictEqual(detached.confirmation, "confirmed")
    assert.deepStrictEqual([attaches, detaches], [1, 1])
  })
)

describe("session feeds", () => {
  it.effect("follows the Coordinator only for a session missing from this Agent Manager", () =>
    Effect.gen(function* () {
      const remote = SessionId.make("01960000-1111-7111-8111-111111111166")
      const manager = yield* fakeLayer({
        GetSession: ({ sessionId: id }) =>
          id === remote
            ? Effect.fail(new SessionNotFound({ sessionId: id }))
            : Effect.succeed({ ...summary, headCursor: 1 }),
        SessionUpdates: () => Stream.concat(Stream.succeed(event(1, piece("local"))), Stream.never)
      })
      const reads: SessionId[] = []
      const client = createClient(
        { url: "ws://127.0.0.1:7420/rpc", token: Redacted.make("fake"), coordinator },
        undefined,
        () => manager,
        () =>
          coordinatorLayerWith({
            ReadTranscript: ({ sessionId: id }) =>
              Effect.sync(() => {
                reads.push(id)
                return { updates: [], headCursor: 1 }
              }),
            TranscriptUpdates: ({ afterCursor }) =>
              Stream.concat(
                Stream.succeed({ ...event((afterCursor ?? 0) + 1, piece("remote")), cut: 12 }),
                Stream.never
              )
          })
      )
      yield* Effect.addFinalizer(() => Effect.tryPromise(client.dispose).pipe(Effect.orDie))
      const local = client.session(sessionId)
      const teammate = client.session(remote)
      local.entries.startSyncImmediate()
      teammate.entries.startSyncImmediate()
      yield* until(() =>
        [local, teammate].every((view) => view.progress.getSnapshot().status === "live")
      )
      assert.deepStrictEqual(reads, [remote])
      assert.isFalse(local.state.getSnapshot().readOnly)
      assert.isTrue(teammate.state.getSnapshot().readOnly)
      assert.deepStrictEqual(teammate.state.getSnapshot().transcript.cuts, { 1: 12 })
      assert.deepInclude(local.progress.getSnapshot().position.inFlight[0], {
        content: [text("local")]
      })
      assert.deepInclude(teammate.progress.getSnapshot().position.inFlight[0], {
        content: [text("remote")]
      })
      yield* Effect.tryPromise({
        try: () => teammate.prompt({ prompt: [text("Cannot send to a teammate's session")] }),
        catch: (error) => assert.instanceOf(error, FeedUnavailable)
      }).pipe(Effect.flip)
    })
  )

  it.effect("samples only a remote head and resumes its cached fold on the same Coordinator", () =>
    Effect.gen(function* () {
      const manager = yield* fakeLayer({
        GetSession: ({ sessionId: id }) => Effect.fail(new SessionNotFound({ sessionId: id })),
        SessionListUpdates: () => Stream.concat(Stream.succeed(listReady("local")), Stream.never)
      })
      const cursors: number[] = []
      const limits: number[] = []
      let changeLogId = ChangeLogId.make("01960000-1111-7111-8111-111111111112")
      const client = createClient(
        { url: "ws://127.0.0.1:7420/rpc", token: Redacted.make("fake"), coordinator },
        (options) => options,
        () => manager,
        () =>
          coordinatorLayerWith({
            ReadTranscript: ({ limit }) =>
              Effect.sync(() => {
                limits.push(limit)
                return { updates: [], headCursor: 1, changeLogId }
              }),
            TranscriptUpdates: ({ afterCursor = 0 }) => {
              cursors.push(afterCursor)
              const notice = event(1, {
                sessionUpdate: "notice",
                severity: "info",
                title: changeLogId
              })
              return afterCursor > 0
                ? Stream.never
                : Stream.concat(Stream.succeed({ ...notice, cut: 8 }), Stream.never)
            }
          })
      )
      yield* Effect.addFinalizer(() => Effect.tryPromise(client.dispose).pipe(Effect.orDie))
      const remote = client.session(sessionId)
      yield* Effect.tryPromise(() => remote.entries.preload())
      yield* Effect.tryPromise(() => remote.entries.reload())
      yield* until(() => cursors.length === 2)
      assert.deepStrictEqual(cursors, [0, 1])
      assert.deepStrictEqual(remote.state.getSnapshot().transcript.cuts, { 1: 8 })
      changeLogId = ChangeLogId.make("01960000-1111-7111-8111-111111111113")
      yield* Effect.tryPromise(() => remote.entries.reload())
      yield* until(() => cursors.length === 3)
      assert.deepStrictEqual(cursors, [0, 1, 0])
      assert.deepStrictEqual(limits, [0, 0, 0])
      assert.deepInclude([...remote.entries.values()][0], { title: changeLogId })
    })
  )

  it.effect("shares a live session until cleanup and replays a fresh view on the next visit", () =>
    Effect.gen(function* () {
      const { client, session } = yield* fakeManager({
        SessionUpdates: () => Stream.concat(Stream.succeed(event(1, piece("one"))), Stream.never)
      })
      assert.strictEqual(client.session(sessionId), session)
      session.entries.startSyncImmediate()
      yield* until(() => session.progress.getSnapshot().position.cursor === 1)
      yield* Effect.tryPromise(() => session.entries.cleanup())
      const fresh = client.session(sessionId)
      assert.notStrictEqual(fresh, session)
      fresh.entries.startSyncImmediate()
      yield* until(() => fresh.progress.getSnapshot().position.cursor === 1)
      assert.deepInclude(fresh.progress.getSnapshot().position.inFlight[0], {
        content: [text("one")]
      })
    })
  )

  it.effect("resumes the unfinished message after disconnect and rejects duplicates and gaps", () =>
    Effect.gen(function* () {
      const cursors: number[] = []
      const rows = yield* Queue.unbounded<SessionUpdateEnvelope, StoreError>()
      const { session } = yield* fakeManager({
        GetSession: () => Effect.succeed({ ...summary, headCursor: 4 }),
        SessionUpdates: ({ afterCursor }) => {
          cursors.push(afterCursor ?? -1)
          switch (cursors.length) {
            case 1:
              return Stream.fromQueue(rows)
            case 2:
              return Stream.succeed(event(4, idle))
            default:
              return Stream.concat(
                Stream.make(event(2, piece("repeat")), event(3, piece("world")), event(4, idle)),
                Stream.never
              )
          }
        }
      })
      const state = session.progress.getSnapshot
      const changed: number[] = []
      const unsubscribe = session.progress.subscribe(() => changed.push(state().position.cursor))
      session.entries.startSyncImmediate()
      yield* Queue.offer(rows, event(1, piece("hello ")))
      yield* Queue.offer(
        rows,
        event(2, { sessionUpdate: "unknown", raw: { sessionUpdate: "new" } })
      )
      yield* until(() => state().position.cursor === 2)
      assert.deepInclude(state().position.inFlight[0], { content: [text("hello ")] })
      assert.strictEqual(session.entries.size, 0)
      assert.strictEqual(session.entries.status, "loading")
      yield* Queue.fail(rows, offline)
      yield* until(() => state().status === "retrying")
      yield* TestClock.adjust(250)
      yield* until(() => cursors.length === 2 && state().status === "retrying")
      assert.strictEqual(state().position.cursor, 2)
      yield* TestClock.adjust(500)
      yield* until(() => state().status === "live")
      unsubscribe()
      assert.include(changed, 4)
      assert.deepEqual(cursors, [0, 2, 2])
      assert.isEmpty(state().position.inFlight)
      assert.strictEqual(session.entries.status, "ready")
      assert.deepInclude(session.entries.base.get("message:answer"), {
        cursor: 1,
        through: 3,
        content: [text("hello world")]
      })
      assert.strictEqual(session.entries.size, 2)
    })
  )

  it.effect(
    "retries calls that immediately fail after a drop and catches up to an idle head with no new events",
    () =>
      Effect.gen(function* () {
        let attempts = 0
        const idleUpdates = yield* Queue.unbounded<SessionUpdateEnvelope, StoreError>()
        const { session } = yield* fakeManager({
          GetSession: () => (++attempts === 2 ? Effect.fail(offline) : Effect.succeed(summary)),
          SessionUpdates: () => {
            if (attempts <= 3) return Stream.fail(offline)
            return attempts === 4 ? Stream.fromQueue(idleUpdates) : Stream.never
          }
        })
        session.entries.startSyncImmediate()
        yield* until(() => session.progress.getSnapshot().status === "retrying")
        yield* TestClock.adjust(250)
        yield* until(() => attempts === 2)
        yield* TestClock.adjust(500)
        yield* until(() => attempts === 3 && session.state.getSnapshot().status === "retrying")
        yield* TestClock.adjust(999)
        assert.strictEqual(attempts, 3)
        yield* TestClock.adjust(1)
        yield* until(() => session.progress.getSnapshot().status === "live")
        assert.strictEqual(attempts, 4)
        assert.strictEqual(session.entries.status, "ready")
        yield* TestClock.adjust(250)
        yield* Queue.fail(idleUpdates, offline)
        yield* until(() => session.progress.getSnapshot().status === "retrying")
        yield* TestClock.adjust(249)
        assert.strictEqual(attempts, 4)
        yield* TestClock.adjust(1)
        yield* until(() => attempts === 5 && session.state.getSnapshot().status === "live")
      })
  )

  it.effect(
    "keeps the old list until caught_up, advances on live revisions, and replaces a different store atomically",
    () =>
      Effect.gen(function* () {
        const calls: (SessionListCursor | undefined)[] = []
        const other = SessionId.make("01960000-1111-7111-8111-111111111199")
        const original = { storeId: "a", revision: 6 }
        const next = { storeId: "b", revision: 1 }
        const first = yield* Queue.unbounded<SessionListUpdate, StoreError>()
        const last = yield* Queue.unbounded<SessionListUpdate, StoreError>()
        const { client } = yield* fakeManager({
          SessionListUpdates: ({ after }) => {
            calls.push(after)
            switch (calls.length) {
              case 1:
                return Stream.fromQueue(first)
              case 2:
                return Stream.concat(
                  Stream.succeed({
                    type: "session",
                    revision: 1,
                    session: { ...summary, title: "partial" }
                  } as const),
                  Stream.fail(offline)
                )
              default:
                return Stream.fromQueue(last)
            }
          }
        })
        const list = client.sessions
        const state = client.listState.getSnapshot
        list.startSyncImmediate()
        yield* Queue.offer(first, { type: "session", revision: 2, session: summary })
        yield* Queue.offer(first, {
          type: "session",
          revision: 5,
          session: { ...summary, id: other }
        })
        yield* Queue.offer(first, { type: "caught_up", cursor: original, snapshot: true })
        yield* until(() => state().status === "live")
        assert.strictEqual(list.size, 2)
        const checker = {
          turn: 2,
          reportingSessionId: other,
          workstreamId: WorkstreamId.make("01960000-1111-7111-8111-111111111116")
        }
        yield* Queue.offer(first, {
          type: "session",
          revision: 9,
          session: { ...summary, title: "live", checker }
        })
        yield* Queue.offer(first, { type: "session", revision: 8, session: summary })
        yield* Queue.offer(first, { type: "unknown", raw: { type: "future" } })
        yield* Queue.fail(first, offline)
        yield* until(() => state().status === "retrying")
        assert.strictEqual(list.get(sessionId)?.title, "live")
        assert.deepStrictEqual(list.get(sessionId)?.checker, checker)
        yield* TestClock.adjust(250)
        yield* until(() => calls.length === 2 && state().status === "retrying")
        assert.strictEqual(list.get(sessionId)?.title, "live")
        yield* TestClock.adjust(500)
        yield* until(() => calls.length === 3)
        assert.deepEqual(calls, [
          undefined,
          { storeId: "a", revision: 9 },
          { storeId: "a", revision: 9 }
        ])
        yield* Queue.offer(last, { type: "session", revision: 1, session: summary })
        yield* Queue.offer(last, { type: "caught_up", cursor: next, snapshot: true })
        yield* until(() => state().position?.storeId === "b")
        assert.strictEqual(list.size, 1)
        assert.isFalse(list.has(other))
        assert.isUndefined(list.get(sessionId)?.title)
        assert.deepEqual(state().position, next)
      })
  )

  it.effect(
    "keeps untouched sessions on an incremental catch-up, even when there are no changes",
    () =>
      Effect.gen(function* () {
        let calls = 0
        const { client } = yield* fakeManager({
          SessionListUpdates: () => {
            calls++
            return calls === 1
              ? Stream.make(
                  { type: "session", revision: 1, session: summary },
                  { type: "caught_up", cursor: { storeId: "a", revision: 1 }, snapshot: true }
                )
              : Stream.concat(
                  Stream.succeed({
                    type: "caught_up",
                    cursor: { storeId: "a", revision: 2 },
                    snapshot: false
                  } as const),
                  Stream.never
                )
          }
        })
        client.sessions.startSyncImmediate()
        yield* until(() => client.listState.getSnapshot().status === "retrying")
        yield* TestClock.adjust(250)
        yield* until(() => client.listState.getSnapshot().position?.revision === 2)
        assert.isTrue(client.sessions.has(sessionId))
      })
  )
})

describe("optimistic actions", () => {
  it.effect(
    "shows each answer on its own request and retires only actions passed by the feed",
    () =>
      Effect.gen(function* () {
        const rows = yield* Queue.unbounded<SessionUpdateEnvelope>()
        const { session } = yield* fakeManager({
          SessionUpdates: () => Stream.fromQueue(rows),
          ResolvePermissionRequest: () => Effect.succeed({ cursor: 3 }),
          ResolveQuestionRequest: () => Effect.succeed({ cursor: 5 })
        })
        session.entries.startSyncImmediate()
        yield* Queue.offer(
          rows,
          event(1, { sessionUpdate: "permission_request", request: permission })
        )
        yield* Queue.offer(rows, event(2, { sessionUpdate: "question_request", request: question }))
        yield* until(() => session.progress.getSnapshot().position.cursor === 2)
        const permissionAnswer = {
          requestId: permission.id,
          outcome: { outcome: "selected", optionId: "approve" }
        } as const
        const questionAnswer = {
          requestId: question.id,
          outcome: { outcome: "answered", answers: [{ selected: [0] }] }
        } as const
        const answering = yield* Effect.forkChild(
          Effect.tryPromise(() => session.resolveQuestion(questionAnswer)),
          { startImmediately: true }
        )
        const approving = yield* Effect.forkChild(
          Effect.tryPromise(() => session.resolvePermission(permissionAnswer)),
          { startImmediately: true }
        )
        const pending = session.pending.getSnapshot
        assert.lengthOf(pending(), 2)
        const cards = Array.from(session.entries.base.values(), (e) =>
          withPendingAnswer(e, pending())
        )
        assert.deepEqual(
          cards.map((e) =>
            e.type === "question" || e.type === "permission" ? e.resolution?.outcome : null
          ),
          [permissionAnswer.outcome, questionAnswer.outcome]
        )
        yield* Queue.offer(
          rows,
          event(3, { sessionUpdate: "permission_resolved", ...permissionAnswer })
        )
        assert.deepEqual(yield* Fiber.join(approving), { cursor: 3, confirmation: "confirmed" })
        assert.deepEqual(
          pending().map((x) => x.type),
          ["question"]
        )
        yield* Queue.offer(rows, event(4, { sessionUpdate: "state_update", state: "running" }))
        yield* until(() => session.progress.getSnapshot().position.cursor === 4)
        assert.lengthOf(pending(), 1)
        yield* Queue.offer(
          rows,
          event(5, { sessionUpdate: "question_resolved", ...questionAnswer })
        )
        yield* Fiber.join(answering)
        assert.isEmpty(pending())
        const confirmed = session.entries.base.get("question:" + question.id)
        assert.deepInclude(confirmed, {
          resolution: { timestamp: 50, cursor: 5, outcome: questionAnswer.outcome }
        })
        if (confirmed)
          assert.strictEqual(
            withPendingAnswer(confirmed, [
              {
                type: "question",
                input: { requestId: question.id, outcome: { outcome: "cancelled" } },
                timestamp: 99
              }
            ]),
            confirmed
          )
      })
  )

  it.effect(
    "shows the pending prompt before the RPC starts and confirms even if its row arrives first",
    () =>
      Effect.gen(function* () {
        const rows = yield* Queue.unbounded<SessionUpdateEnvelope>()
        const reply = yield* Deferred.make<{ messageId: typeof userId; cursor: number }>()
        let received: string | undefined
        const { session } = yield* fakeManager({
          SessionUpdates: () => Stream.fromQueue(rows),
          PromptSession: (input) => {
            received = input.idempotencyKey
            return Deferred.await(reply)
          }
        })
        const prompt = [text("write")] as const
        const sent = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt, idempotencyKey: "retry" })),
          { startImmediately: true }
        )
        assert.deepInclude(session.pending.getSnapshot()[0], {
          type: "pending_prompt",
          content: prompt,
          key: "retry"
        })
        yield* Queue.offer(
          rows,
          event(1, { sessionUpdate: "user_message", messageId: userId, content: prompt })
        )
        yield* Queue.offer(rows, event(2, { sessionUpdate: "state_update", state: "running" }))
        yield* until(
          () => session.progress.getSnapshot().position.cursor === 2 && received !== undefined
        )
        assert.strictEqual(received, "retry")
        yield* Deferred.succeed(reply, { messageId: userId, cursor: 1 })
        assert.deepEqual(yield* Fiber.join(sent), {
          messageId: userId,
          cursor: 1,
          confirmation: "confirmed"
        })
        assert.isEmpty(session.pending.getSnapshot())
        assert.strictEqual(session.entries.size, 1)
      })
  )

  it.effect("rolls back failed prompts and answers with the original RPC errors", () =>
    Effect.gen(function* () {
      const { session } = yield* fakeManager({
        PromptSession: () => Effect.fail(new SessionClosed({ sessionId })),
        ResolvePermissionRequest: () =>
          Effect.fail(new PermissionAlreadyAnswered({ requestId: permission.id })),
        ResolveQuestionRequest: () =>
          Effect.fail(new InvalidQuestionAnswer({ requestId: question.id }))
      })
      const sizes: number[] = []
      const unsubscribe = session.pending.subscribe(() =>
        sizes.push(session.pending.getSnapshot().length)
      )
      const error = yield* Effect.flip(
        Effect.tryPromise(() => session.prompt({ prompt: [text("x")] }))
      )
      assert.instanceOf(error.cause, PromptFailed)
      assert.instanceOf(error.cause.cause, SessionClosed)
      assert.isNotEmpty(error.cause.idempotencyKey)
      const denied = yield* Effect.flip(
        Effect.tryPromise(() =>
          session.resolvePermission({ requestId: permission.id, outcome: { outcome: "cancelled" } })
        )
      )
      assert.instanceOf(denied.cause, PermissionAlreadyAnswered)
      const invalid = yield* Effect.flip(
        Effect.tryPromise(() =>
          session.resolveQuestion({ requestId: question.id, outcome: { outcome: "cancelled" } })
        )
      )
      assert.instanceOf(invalid.cause, InvalidQuestionAnswer)
      unsubscribe()
      assert.deepEqual(sizes, [1, 0, 1, 0, 1, 0])
      assert.isEmpty(session.pending.getSnapshot())
      assert.strictEqual(session.entries.size, 0)
    })
  )
})

describe("one-off calls", () => {
  it.effect(
    "refreshes registered projects after a change, retaining removed ones for closed sessions",
    () =>
      Effect.gen(function* () {
        const project: Project = { id: projectId, name: "test", path: "/src", createdAt: 0 }
        let rows: readonly Project[] = []
        const { client } = yield* fakeManager({
          ListProjects: ({ includeRemoved }) =>
            Effect.succeed(
              includeRemoved ? rows : rows.filter((row) => row.removedAt === undefined)
            ),
          RegisterProject: () =>
            Effect.sync(() => {
              rows = [project]
              return project
            }),
          RemoveProject: () =>
            Effect.sync(() => {
              rows = [{ ...project, removedAt: 2 }]
            })
        })
        yield* Effect.tryPromise(() => client.projects.preload())
        assert.strictEqual(client.projects.size, 0)
        assert.deepEqual(
          yield* Effect.tryPromise(() => client.registerProject({ name: "test", path: "/src" })),
          project
        )
        yield* until(() => client.projects.has(projectId))
        yield* Effect.tryPromise(() => client.removeProject({ projectId }))
        yield* until(() => client.projects.get(projectId)?.removedAt === 2)
        assert.deepEqual(client.projects.base.get(projectId), { ...project, removedAt: 2 })
      })
  )

  it.effect("passes through session and agent operations without speculative changes", () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const { client } = yield* fakeManager({
        CreateSession: ({ agent, firstPrompt }) => {
          assert.deepStrictEqual(firstPrompt, {
            prompt: [{ type: "text", text: "First" }],
            idempotencyKey: "creation-1",
            workstream: { type: "none" }
          })
          return Effect.succeed({ ...summary, agent })
        },
        RenameSession: ({ title }) => Effect.succeed({ ...summary, title }),
        GetSession: ({ sessionId: id }) => Effect.succeed({ ...summary, id, title: "asked" }),
        SetSessionConfig: ({ value }) => Effect.succeed({ ...summary, config: { mode: value } }),
        CancelSession: () =>
          Effect.sync(() => {
            calls.push("cancel")
          }),
        CloseSession: () => Effect.succeed({ ...summary, closedAt: 2 }),
        RemoveSessionWorktree: () =>
          Effect.sync(() => {
            calls.push("remove")
          }),
        GetAgentStatus: () =>
          Effect.succeed({ found: false, requiredVersion: "1", loggedIn: false }),
        GetAgentOptions: () => Effect.succeed({ models: [], modes: [], modelsFrom: "fallback" }),
        GetAgentDefaults: () => Effect.succeed({ mode: "default", standardMode: "default" }),
        SetAgentDefaultMode: ({ mode }) => Effect.succeed({ mode, standardMode: "default" })
      })
      const agent = "claude"
      assert.strictEqual(
        (yield* Effect.tryPromise(() =>
          client.createSession({
            agent,
            projectId,
            firstPrompt: {
              prompt: [{ type: "text", text: "First" }],
              idempotencyKey: "creation-1",
              workstream: { type: "none" }
            }
          })
        )).agent,
        agent
      )
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.renameSession({ sessionId, title: "renamed" })))
          .title,
        "renamed"
      )
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.getSession({ sessionId }))).title,
        "asked"
      )
      assert.deepEqual(
        (yield* Effect.tryPromise(() =>
          client.setSessionConfig({ sessionId, configId: "mode", value: "plan" })
        )).config,
        { mode: "plan" }
      )
      yield* Effect.tryPromise(() => client.cancelSession({ sessionId }))
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.closeSession({ sessionId }))).closedAt,
        2
      )
      yield* Effect.tryPromise(() => client.removeSessionWorktree({ sessionId }))
      assert.deepEqual(calls, ["cancel", "remove"])
      assert.isFalse((yield* Effect.tryPromise(() => client.getAgentStatus({ agent }))).found)
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.getAgentOptions({ agent }))).modelsFrom,
        "fallback"
      )
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.getAgentDefaults({ agent }))).mode,
        "default"
      )
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.setAgentDefaultMode({ agent, mode: "plan" }))).mode,
        "plan"
      )
    })
  )
})

describe("client lifecycle", () => {
  it.effect(
    "reports reconnect, wakes a backing-off feed, refreshes projects and disposes the runtime",
    () =>
      Effect.gen(function* () {
        let report: ((next: Connection) => void) | undefined
        let attempts = 0
        let reads = 0
        let closed = false
        const layer = yield* fakeLayer({
          ListProjects: () =>
            Effect.succeed([{ id: projectId, path: "/src", name: String(++reads), createdAt: 1 }]),
          SessionListUpdates: () => {
            attempts++
            if (attempts <= 3) return Stream.fail(offline)
            return Stream.concat(
              Stream.succeed({
                type: "caught_up",
                snapshot: true,
                cursor: { storeId: "a", revision: 0 }
              } as const),
              Stream.never
            ).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  closed = true
                })
              )
            )
          }
        })
        const client = createClient(
          {
            url: "ws://127.0.0.1:7420/rpc",
            token: Redacted.make("fake"),
            onConnection: () => {
              throw new Error("host callback")
            },
            coordinator
          },
          undefined,
          (options) => {
            report = options.onConnection
            return layer
          },
          idleCoordinatorLayer
        )
        yield* Effect.addFinalizer(() => Effect.tryPromise(client.dispose).pipe(Effect.orDie))
        assert.strictEqual(client.connection.getSnapshot().status, "connecting")
        assert.isDefined(report)
        const states: string[] = []
        client.connection.subscribe(() => {
          throw new Error("listener")
        })
        client.connection.subscribe(() => states.push(client.connection.getSnapshot().status))
        report({ status: "live" })
        yield* Effect.tryPromise(() => client.projects.preload())
        assert.strictEqual(client.projects.get(projectId)?.name, "1")
        report({ status: "retrying" })
        client.sessions.startSyncImmediate()
        yield* until(() => client.listState.getSnapshot().status === "retrying")
        yield* TestClock.adjust(250)
        yield* until(() => attempts === 2)
        yield* TestClock.adjust(500)
        yield* until(() => attempts === 3)
        report({ status: "live" })
        // No clock advance: the next timer would take a full second.
        yield* until(() => client.listState.getSnapshot().status === "live" && reads === 2)
        assert.deepEqual(states, ["live", "retrying", "live"])
        assert.strictEqual(attempts, 4)
        assert.strictEqual(client.projects.get(projectId)?.name, "2")
        yield* Effect.tryPromise(client.dispose)
        assert.isTrue(closed)
        assert.strictEqual(client.sessions.status, "cleaned-up")
        assert.strictEqual(client.projects.status, "cleaned-up")
        yield* Effect.flip(Effect.tryPromise(() => client.getAgentDefaults({ agent: "claude" })))
      })
  )

  it("needs the Workstream Coordinator's address and token, as every host gives them (0027)", () => {
    assert.isFunction(withoutCoordinator)
  })

  it.effect("reconnects now when asked, and says how that attempt went", () =>
    Effect.gen(function* () {
      let report: ((next: Connection) => void) | undefined
      const retryNow = new RetryNow()
      let woken = 0
      retryNow.now = () => {
        woken++
        return true
      }
      const layer = yield* fakeLayer()
      const client = createClient(
        { url: "ws://127.0.0.1:7420/rpc", token: Redacted.make("fake"), retryNow, coordinator },
        undefined,
        (options) => {
          report = options.onConnection
          return layer
        },
        idleCoordinatorLayer
      )
      yield* Effect.addFinalizer(() => Effect.tryPromise(client.dispose).pipe(Effect.orDie))
      report?.({ status: "retrying" })
      const first = client.reconnect()
      assert.strictEqual(woken, 1)
      report?.({ status: "retrying" })
      assert.deepEqual(yield* Effect.promise(() => first), { status: "retrying" })
      const second = client.reconnect()
      report?.({ status: "live" })
      assert.deepEqual(yield* Effect.promise(() => second), { status: "live" })
      // Live already: nothing to do.
      assert.deepEqual(yield* Effect.promise(() => client.reconnect()), { status: "live" })
      assert.strictEqual(woken, 2)
    })
  )

  it.effect("stops on SessionNotFound, and refuses to dispatch an action from a missing feed", () =>
    Effect.gen(function* () {
      let reads = 0
      let sent = 0
      const { session } = yield* fakeManager({
        GetSession: () => {
          reads++
          return Effect.fail(new SessionNotFound({ sessionId }))
        },
        PromptSession: () => {
          sent++
          return Effect.succeed({ cursor: 1, messageId: userId })
        }
      })
      session.entries.startSyncImmediate()
      yield* until(() => session.state.getSnapshot().status === "missing")
      yield* TestClock.adjust("1 minute")
      const result = yield* Effect.flip(
        Effect.tryPromise(() => session.prompt({ prompt: [text("no")] }))
      )
      assert.instanceOf(result.cause, FeedUnavailable)
      assert.deepEqual([reads, sent], [1, 0])
      assert.isEmpty(session.pending.getSnapshot())
    })
  )

  it.effect(
    "rejects stale actions and refuses to start a second feed through a retired collection",
    () =>
      Effect.gen(function* () {
        let streams = 0
        let calls = 0
        const { client, session } = yield* fakeManager({
          SessionUpdates: () => {
            streams++
            return Stream.never
          },
          ResolvePermissionRequest: () => {
            calls++
            return Effect.succeed({ cursor: 1 })
          }
        })
        session.entries.startSyncImmediate()
        yield* until(() => streams === 1)
        yield* Effect.tryPromise(() => session.entries.cleanup())
        const next = client.session(sessionId)
        next.entries.startSyncImmediate()
        yield* until(() => streams === 2)
        const error = yield* Effect.flip(
          Effect.tryPromise(() =>
            session.resolvePermission({
              requestId: permission.id,
              outcome: { outcome: "cancelled" }
            })
          )
        )
        assert.instanceOf(error.cause, FeedUnavailable)
        const stale = yield* Effect.flip(Effect.tryPromise(() => session.entries.preload()))
        assert.instanceOf(stale.cause, FeedUnavailable)
        assert.deepEqual([streams, calls], [2, 0])
        assert.strictEqual(client.session(sessionId), next)
        yield* Effect.tryPromise(() => session.entries.cleanup())
      })
  )

  it.effect(
    "resolves an accepted prompt as unconfirmed when cleanup wins the race to its cursor",
    () =>
      Effect.gen(function* () {
        let received = false
        const { session } = yield* fakeManager({
          PromptSession: () => {
            received = true
            return Effect.succeed({ messageId: userId, cursor: 7 })
          }
        })
        const action = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt: [text("yes")] }))
        )
        yield* until(() => received)
        yield* Effect.tryPromise(() => session.entries.cleanup())
        assert.deepEqual(yield* Fiber.join(action), {
          messageId: userId,
          cursor: 7,
          confirmation: "sent-but-unconfirmed"
        })
        assert.isEmpty(session.pending.getSnapshot())
      })
  )

  it.effect(
    "stops waiting for an accepted prompt while the feed retries, and never confirms it on a replacement store",
    () =>
      Effect.gen(function* () {
        const rows = yield* Queue.unbounded<SessionUpdateEnvelope, StoreError>()
        const replacement = yield* Queue.unbounded<SessionUpdateEnvelope>()
        let streams = 0
        let reachable = true
        const { session } = yield* fakeManager({
          GetSession: () =>
            reachable ? Effect.succeed({ ...summary, headCursor: 0 }) : Effect.fail(offline),
          SessionUpdates: () => {
            streams++
            return streams === 1 ? Stream.fromQueue(rows) : Stream.fromQueue(replacement)
          },
          PromptSession: () =>
            Effect.gen(function* () {
              // The transcript disconnects before the prompt's row reaches it.
              reachable = false
              yield* Queue.fail(rows, offline)
              return { messageId: userId, cursor: 1 }
            })
        })
        yield* Effect.tryPromise(() => session.entries.preload())
        let settled = false
        const action = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt: [text("hi")] })).pipe(
            Effect.ensuring(Effect.sync(() => (settled = true)))
          )
        )
        yield* until(() => session.state.getSnapshot().status === "retrying")
        yield* TestClock.adjust("30 seconds")
        yield* until(() => settled)
        assert.isEmpty(session.pending.getSnapshot())
        // A replacement store brings an unrelated update at the same cursor.
        reachable = true
        yield* TestClock.adjust("10 seconds")
        yield* until(() => streams === 2)
        yield* Queue.offer(replacement, event(1, idle))
        yield* until(() => session.entries.has("turn:1"))
        assert.deepEqual(yield* Fiber.join(action), {
          messageId: userId,
          cursor: 1,
          confirmation: "sent-but-unconfirmed"
        })
      })
  )

  it.effect("resolves an accepted answer as unconfirmed when the feed's history regresses", () =>
    Effect.gen(function* () {
      const rows = yield* Queue.unbounded<SessionUpdateEnvelope, StoreError>()
      const replacement = yield* Queue.unbounded<SessionUpdateEnvelope>()
      let streams = 0
      let head = 3
      const { session } = yield* fakeManager({
        GetSession: () => Effect.succeed({ ...summary, headCursor: head }),
        SessionUpdates: () => {
          streams++
          return streams === 1 ? Stream.fromQueue(rows) : Stream.fromQueue(replacement)
        },
        ResolvePermissionRequest: () =>
          Effect.gen(function* () {
            // The Agent Manager comes back with an older copy of the log.
            head = 1
            yield* Queue.fail(rows, offline)
            return { cursor: 4 }
          })
      })
      session.entries.startSyncImmediate()
      yield* Queue.offer(
        rows,
        event(1, { sessionUpdate: "permission_request", request: permission })
      )
      yield* Queue.offer(rows, event(2, { sessionUpdate: "state_update", state: "running" }))
      yield* Queue.offer(rows, event(3, piece("a")))
      yield* until(() => session.progress.getSnapshot().position.cursor === 3)
      let settled = false
      const action = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          session.resolvePermission({
            requestId: permission.id,
            outcome: { outcome: "cancelled" }
          })
        ).pipe(Effect.ensuring(Effect.sync(() => (settled = true))))
      )
      yield* until(() => session.state.getSnapshot().status === "retrying")
      yield* TestClock.adjust("1 second")
      yield* until(() => streams === 2)
      yield* Queue.offer(replacement, event(1, idle))
      for (const cursor of [2, 3, 4])
        yield* Queue.offer(
          replacement,
          event(cursor, { sessionUpdate: "state_update", state: "running" })
        )
      yield* until(() => session.progress.getSnapshot().position.cursor === 4)
      // The replacement log passes the reply's cursor, without the answer.
      assert.isFalse(settled)
      yield* TestClock.adjust("15 seconds")
      assert.deepEqual(yield* Fiber.join(action), {
        cursor: 4,
        confirmation: "sent-but-unconfirmed"
      })
    })
  )

  it.effect("leaves an answer unconfirmed when its view is cleaned up before the reply", () =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<{ cursor: number }>()
      const rows = yield* Queue.unbounded<SessionUpdateEnvelope>()
      let sent = false
      const { session } = yield* fakeManager({
        SessionUpdates: () => Stream.fromQueue(rows),
        ResolveQuestionRequest: () => {
          sent = true
          return Deferred.await(reply)
        }
      })
      const input = { requestId: question.id, outcome: { outcome: "cancelled" } } as const
      const action = yield* Effect.forkChild(
        Effect.tryPromise(() => session.resolveQuestion(input))
      )
      yield* until(() => sent)
      yield* Queue.offer(rows, event(1, { sessionUpdate: "question_request", request: question }))
      yield* Queue.offer(rows, event(2, { sessionUpdate: "question_resolved", ...input }))
      yield* until(() => session.progress.getSnapshot().position.cursor === 2)
      yield* Effect.tryPromise(() => session.entries.cleanup())
      yield* Deferred.succeed(reply, { cursor: 2 })
      // The view that showed the answer is gone: nothing shows it now.
      assert.deepEqual(yield* Fiber.join(action), {
        cursor: 2,
        confirmation: "sent-but-unconfirmed"
      })
    })
  )

  it.effect("never reports a rejected answer when the feed fails before the reply arrives", () =>
    Effect.gen(function* () {
      const rows = yield* Queue.unbounded<SessionUpdateEnvelope, SessionNotFound>()
      const reply = yield* Deferred.make<{ cursor: number }>()
      let received = false
      const { session } = yield* fakeManager({
        SessionUpdates: () => Stream.fromQueue(rows),
        ResolveQuestionRequest: () => {
          received = true
          return Deferred.await(reply)
        }
      })
      const answer = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          session.resolveQuestion({ requestId: question.id, outcome: { outcome: "cancelled" } })
        )
      )
      yield* until(() => received)
      yield* Queue.fail(rows, new SessionNotFound({ sessionId }))
      yield* until(() => session.state.getSnapshot().status === "missing")
      yield* Deferred.succeed(reply, { cursor: 10 })
      assert.deepEqual(yield* Fiber.join(answer), {
        cursor: 10,
        confirmation: "sent-but-unconfirmed"
      })
      assert.isEmpty(session.pending.getSnapshot())
    })
  )

  it.effect("returns the generated key with a lost prompt reply, permitting a safe retry", () =>
    Effect.gen(function* () {
      const keys: (string | undefined)[] = []
      const { session } = yield* fakeManager({
        SessionUpdates: () =>
          Stream.concat(
            Stream.succeed(
              event(1, {
                sessionUpdate: "user_message",
                messageId: userId,
                content: [text("first")]
              })
            ),
            Stream.never
          ),
        PromptSession: ({ idempotencyKey }) => {
          keys.push(idempotencyKey)
          return keys.length === 1
            ? Effect.fail(offline)
            : Effect.succeed({ cursor: 1, messageId: userId })
        }
      })
      const prompt = [text("first")] as const
      const result = yield* Effect.flip(Effect.tryPromise(() => session.prompt({ prompt })))
      assert.instanceOf(result.cause, PromptFailed)
      const key = result.cause.idempotencyKey
      assert.strictEqual(result.cause.cause, offline)
      const retry = yield* Effect.tryPromise(() => session.prompt({ prompt, idempotencyKey: key }))
      assert.deepEqual(keys, [key, key])
      assert.strictEqual(retry.confirmation, "confirmed")
      assert.strictEqual(session.entries.size, 1)
    })
  )

  it.effect(
    "isolates a throwing feed listener and keeps status subscribers off the token path",
    () =>
      Effect.gen(function* () {
        const rows = yield* Queue.unbounded<SessionUpdateEnvelope>()
        const { session } = yield* fakeManager({ SessionUpdates: () => Stream.fromQueue(rows) })
        yield* Effect.tryPromise(() => session.entries.preload())
        let changes = 0
        let tokens = 0
        session.progress.subscribe(() => {
          throw new Error("subscriber")
        })
        session.progress.subscribe(() => tokens++)
        session.state.subscribe(() => changes++)
        yield* Queue.offer(rows, event(1, piece("a")))
        yield* until(() => tokens === 1)
        yield* Queue.offer(rows, event(2, piece("b")))
        yield* until(() => tokens === 2)
        assert.strictEqual(changes, 0)
        yield* Queue.offer(rows, event(3, idle))
        yield* until(() => changes === 1)
        assert.deepInclude(session.entries.base.get("message:answer"), { content: [text("ab")] })
        assert.strictEqual(session.state.getSnapshot().status, "live")
      })
  )

  it.effect(
    "never confirms a prompt on a replacement store's unrelated update while the first log was still loading",
    () =>
      Effect.gen(function* () {
        const lists = yield* Queue.unbounded<SessionListUpdate, StoreError>()
        let listCalls = 0
        let reads = 0
        let received = false
        const { session } = yield* fakeManager(
          {
            SessionListUpdates: () =>
              ++listCalls === 1
                ? Stream.fromQueue(lists)
                : Stream.concat(Stream.succeed(listReady("b")), Stream.never),
            // Store A's head never answers: the prompt is accepted meanwhile.
            GetSession: () =>
              ++reads === 1 ? Effect.never : Effect.succeed({ ...summary, headCursor: 1 }),
            SessionUpdates: () => Stream.concat(Stream.succeed(event(1, idle)), Stream.never),
            PromptSession: () => {
              received = true
              return Effect.succeed({ messageId: userId, cursor: 1 })
            }
          },
          (options) => options
        )
        yield* Queue.offer(lists, listReady("a"))
        session.entries.startSyncImmediate()
        yield* until(() => reads === 1)
        let settled = false
        const action = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt: [text("hi")] })).pipe(
            Effect.ensuring(Effect.sync(() => (settled = true)))
          )
        )
        yield* until(() => received)
        yield* Queue.fail(lists, offline)
        yield* until(() => session.state.getSnapshot().status === "retrying")
        yield* TestClock.adjust(250)
        yield* until(() => session.entries.has("turn:1"))
        assert.isFalse(settled)
        yield* TestClock.adjust("15 seconds")
        assert.deepEqual(yield* Fiber.join(action), {
          messageId: userId,
          cursor: 1,
          confirmation: "sent-but-unconfirmed"
        })
        assert.isEmpty(session.pending.getSnapshot())
      })
  )

  it.effect(
    "confirms a prompt only by its own message, never by a previous store's further cursor",
    () =>
      Effect.gen(function* () {
        const lists = yield* Queue.unbounded<SessionListUpdate, StoreError>()
        const replacement = yield* Queue.unbounded<SessionUpdateEnvelope>()
        const head = yield* Deferred.make<typeof summary>()
        let listCalls = 0
        let reads = 0
        const { session } = yield* fakeManager(
          {
            SessionListUpdates: () =>
              ++listCalls === 1
                ? Stream.fromQueue(lists)
                : Stream.concat(Stream.succeed(listReady("b")), Stream.never),
            GetSession: () =>
              ++reads === 1 ? Effect.succeed({ ...summary, headCursor: 2 }) : Deferred.await(head),
            SessionUpdates: () =>
              reads === 1
                ? Stream.concat(
                    Stream.make(
                      event(1, idle),
                      event(2, { sessionUpdate: "notice", severity: "info", title: "Saved" })
                    ),
                    Stream.never
                  )
                : Stream.fromQueue(replacement),
            PromptSession: () => Effect.succeed({ messageId: userId, cursor: 1 })
          },
          (options) => options
        )
        yield* Queue.offer(lists, listReady("a"))
        yield* Effect.tryPromise(() => session.entries.preload())
        assert.strictEqual(session.progress.getSnapshot().position.cursor, 2)
        yield* Queue.fail(lists, offline)
        yield* until(() => session.state.getSnapshot().status === "retrying")
        yield* TestClock.adjust(250)
        // Store B's log is loading when it accepts the prompt at cursor 1.
        yield* until(() => reads === 2)
        let settled = false
        const action = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt: [text("hi")] })).pipe(
            Effect.ensuring(Effect.sync(() => (settled = true)))
          ),
          { startImmediately: true }
        )
        yield* until(() => session.pending.getSnapshot().length === 1)
        yield* TestClock.adjust(1)
        assert.isFalse(settled)
        yield* Deferred.succeed(head, { ...summary, headCursor: 1 })
        yield* until(() => !session.entries.has("notice:2"))
        assert.isFalse(settled)
        yield* Queue.offer(
          replacement,
          event(1, { sessionUpdate: "user_message", messageId: userId, content: [text("hi")] })
        )
        assert.deepEqual(yield* Fiber.join(action), {
          messageId: userId,
          cursor: 1,
          confirmation: "confirmed"
        })
      })
  )

  // The desktop's SQLite wrapper starts the feed only once its metadata has
  // loaded. This fake wrapper holds the start for as long as the test wants.
  it.effect(
    "resolves an accepted prompt as unconfirmed when its view is cleaned up before its feed starts",
    () =>
      Effect.gen(function* () {
        const { session } = yield* fakeManager(
          { PromptSession: () => Effect.succeed({ messageId: userId, cursor: 1 }) },
          asyncListWrap(() => new Promise<void>(() => {}), undefined, "transcript:" + sessionId)
        )
        const action = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt: [text("hi")] }))
        )
        yield* awaitingConfirmation
        yield* Effect.tryPromise(() => session.entries.cleanup())
        assert.strictEqual(session.state.getSnapshot().status, "connecting")
        assert.deepEqual(yield* Fiber.join(action), {
          messageId: userId,
          cursor: 1,
          confirmation: "sent-but-unconfirmed"
        })
        assert.isEmpty(session.pending.getSnapshot())
      })
  )

  it.effect(
    "resolves an accepted prompt as unconfirmed when the runtime is disposed while it waits",
    () =>
      Effect.gen(function* () {
        const { runtime, session } = yield* fakeManager(
          { PromptSession: () => Effect.succeed({ messageId: userId, cursor: 1 }) },
          asyncListWrap(() => new Promise<void>(() => {}), undefined, "transcript:" + sessionId)
        )
        const action = yield* Effect.forkChild(
          Effect.tryPromise(() => session.prompt({ prompt: [text("hi")] }))
        )
        yield* awaitingConfirmation
        yield* Effect.tryPromise(() => runtime.dispose())
        assert.deepEqual(yield* Fiber.join(action), {
          messageId: userId,
          cursor: 1,
          confirmation: "sent-but-unconfirmed"
        })
        assert.isEmpty(session.pending.getSnapshot())
      })
  )

  for (const [what, resolution] of [
    ["another outcome at its cursor, as a restored log cancels it", { cursor: 3, cancelled: true }],
    ["its outcome at another cursor", { cursor: 4, cancelled: false }]
  ] as const) {
    it.effect(`never confirms an answer by its request's resolution with ${what}`, () =>
      Effect.gen(function* () {
        const rows = yield* Queue.unbounded<SessionUpdateEnvelope>()
        const { session } = yield* fakeManager({
          SessionUpdates: () => Stream.fromQueue(rows),
          ResolvePermissionRequest: () => Effect.succeed({ cursor: 3 }),
          ResolveQuestionRequest: () => Effect.succeed({ cursor: 3 })
        })
        session.entries.startSyncImmediate()
        yield* Queue.offer(
          rows,
          event(1, { sessionUpdate: "permission_request", request: permission })
        )
        yield* Queue.offer(rows, event(2, { sessionUpdate: "question_request", request: question }))
        yield* until(() => session.progress.getSnapshot().position.cursor === 2)
        const permissionAnswer = {
          requestId: permission.id,
          outcome: { outcome: "selected", optionId: "approve" }
        } as const
        const questionAnswer = {
          requestId: question.id,
          outcome: { outcome: "answered", answers: [{ selected: [0] }] }
        } as const
        const approving = yield* Effect.forkChild(
          Effect.tryPromise(() => session.resolvePermission(permissionAnswer)),
          { startImmediately: true }
        )
        const answering = yield* Effect.forkChild(
          Effect.tryPromise(() => session.resolveQuestion(questionAnswer)),
          { startImmediately: true }
        )
        yield* awaitingConfirmation
        const cancelled = { outcome: "cancelled" } as const
        if (resolution.cursor === 4)
          yield* Queue.offer(rows, event(3, { sessionUpdate: "state_update", state: "running" }))
        yield* Queue.offer(
          rows,
          event(resolution.cursor, {
            sessionUpdate: "permission_resolved",
            requestId: permission.id,
            outcome: resolution.cancelled ? cancelled : permissionAnswer.outcome
          })
        )
        yield* Queue.offer(
          rows,
          event(resolution.cursor + 1, {
            sessionUpdate: "question_resolved",
            requestId: question.id,
            outcome: resolution.cancelled ? cancelled : questionAnswer.outcome
          })
        )
        yield* until(() => session.progress.getSnapshot().position.cursor === resolution.cursor + 1)
        yield* TestClock.adjust(15_000)
        assert.deepEqual(yield* Fiber.join(approving), {
          cursor: 3,
          confirmation: "sent-but-unconfirmed"
        })
        assert.deepEqual(yield* Fiber.join(answering), {
          cursor: 3,
          confirmation: "sent-but-unconfirmed"
        })
      })
    )
  }

  it.effect("refuses new prompts after a rejected commit without calling the server", () =>
    Effect.gen(function* () {
      let sent = 0
      const { session } = yield* fakeManager(
        {
          SessionListUpdates: () =>
            Stream.concat(
              Stream.succeed({
                type: "caught_up",
                snapshot: true,
                cursor: { storeId: "a", revision: 1 }
              } as const),
              Stream.never
            ),
          PromptSession: () => {
            sent++
            return Effect.succeed({ messageId: userId, cursor: 1 })
          }
        },
        (options) =>
          options.id?.startsWith("transcript:")
            ? {
                ...options,
                sync: {
                  ...options.sync,
                  sync(params) {
                    return options.sync.sync({
                      ...params,
                      commit(signal) {
                        const receipt = params.commit(signal)
                        return Promise.resolve(receipt).then(() =>
                          Promise.reject(new Error("write failed"))
                        )
                      }
                    })
                  }
                }
              }
            : options
      )
      session.entries.startSyncImmediate()
      yield* until(() => session.state.getSnapshot().status === "failed")
      const failure = yield* Effect.flip(
        Effect.tryPromise(() => session.prompt({ prompt: [text("no")] }))
      )
      assert.instanceOf(failure.cause, FeedUnavailable)
      assert.strictEqual(sent, 0)
      assert.isEmpty(session.pending.getSnapshot())
    })
  )
})

/** Until an accepted action's confirmation bound is running: its reply is in. */
const awaitingConfirmation = TestClock.testClockWith((clock) =>
  until(() => clock.stateUnsafe().sleeps.some(([deadline]) => deadline === 15_000))
)

function asyncListWrap(
  beforeStart: () => Promise<void> = () => Promise.resolve(),
  rejectCommit: () => boolean = () => false,
  id = "sessions"
): WrapCollection {
  return (options) => {
    if (options.id !== id) return options
    return {
      ...options,
      sync: {
        ...options.sync,
        sync(params) {
          let cancelled = false
          let inner: ReturnType<typeof options.sync.sync>
          void beforeStart().then(() => {
            if (cancelled) return
            inner = options.sync.sync({
              ...params,
              commit(signal) {
                const receipt = params.commit(signal)
                if (!rejectCommit()) return receipt
                return Promise.resolve(receipt).then(() => {
                  throw new Error("collection write failed")
                })
              }
            })
          })
          return () => {
            cancelled = true
            return typeof inner === "function" ? inner() : inner?.cleanup?.()
          }
        }
      }
    }
  }
}

const listReady = (storeId: string): SessionListUpdate => ({
  type: "caught_up",
  snapshot: true,
  cursor: { storeId, revision: 1 }
})

/** Let the real collection keep its rows, but supply the old format on reload. */
function withLegacyCheckpoint(id: string, checkpoint: () => unknown): WrapCollection {
  return (options) => ({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        const metadata = params.metadata
        if (options.id !== id || metadata === undefined) return options.sync.sync(params)
        return options.sync.sync({
          ...params,
          metadata: {
            ...metadata,
            collection: {
              ...metadata.collection,
              get: (key) =>
                (key === "kunkodo.position" ? checkpoint() : undefined) ??
                metadata.collection.get(key)
            }
          }
        })
      }
    }
  })
}

describe("resuming a collection", () => {
  const notice = event(2, { sessionUpdate: "notice", severity: "info", title: "Saved" })

  it.effect("replays a legacy session list once to recover the checker role", () =>
    Effect.gen(function* () {
      const cursor = { storeId: "a", revision: 1 }
      const requests: Array<SessionListCursor | undefined> = []
      const checker = {
        turn: 2,
        reportingSessionId: SessionId.make("01960000-1111-7111-8111-111111111119"),
        workstreamId: WorkstreamId.make("01960000-1111-7111-8111-111111111116")
      }
      let legacy: SessionListCursor | undefined
      let current = summary
      const { client } = yield* fakeManager(
        {
          SessionListUpdates: ({ after }) => {
            requests.push(after)
            return Stream.concat(
              after
                ? Stream.succeed({ type: "caught_up", snapshot: false, cursor } as const)
                : Stream.make(
                    { type: "session", revision: 1, session: current } as const,
                    listReady("a")
                  ),
              Stream.never
            )
          }
        },
        withLegacyCheckpoint("sessions", () => legacy)
      )
      yield* Effect.tryPromise(() => client.sessions.preload())
      assert.isUndefined(client.sessions.get(sessionId)?.checker)
      legacy = cursor
      current = { ...summary, checker }
      yield* Effect.tryPromise(() => client.sessions.reload())
      assert.deepStrictEqual(client.sessions.get(sessionId)?.checker, checker)
      legacy = undefined
      yield* Effect.tryPromise(() => client.sessions.reload())
      assert.deepStrictEqual(requests, [undefined, undefined, cursor])
      assert.deepStrictEqual(client.sessions.get(sessionId)?.checker, checker)
    })
  )

  it.effect("replays a legacy transcript once to recover an event origin", () =>
    Effect.gen(function* () {
      const cursors: number[] = []
      const prompt = {
        sessionUpdate: "user_message",
        messageId: userId,
        content: [text("Review")]
      } as const
      const dispute: AgentEvent = {
        type: "decision_disputed",
        workstreamId: WorkstreamId.make("01960000-1111-7111-8111-111111111116"),
        decisionId: EntryId.make("01960000-1111-7111-8111-111111111115"),
        author: { type: "person", name: "Engineer" },
        reason: "Review"
      }
      let legacy = false
      const { session } = yield* fakeManager(
        {
          SessionListUpdates: () => Stream.concat(Stream.succeed(listReady("a")), Stream.never),
          GetSession: () => Effect.succeed({ ...summary, headCursor: 2 }),
          SessionUpdates: ({ afterCursor = 0 }) => {
            cursors.push(afterCursor)
            const update = legacy
              ? { ...prompt, origin: { type: "event", event: dispute } as const }
              : prompt
            return Stream.concat(
              Stream.fromIterable([event(1, update), event(2, idle)].slice(afterCursor)),
              Stream.never
            )
          }
        },
        withLegacyCheckpoint("transcript:" + sessionId, () =>
          legacy
            ? { storeId: "a", cursor: 2, head: 2, status: { state: "idle", plans: {} } }
            : undefined
        )
      )
      yield* Effect.tryPromise(() => session.entries.preload())
      assert.isFalse([...session.entries.values()].some((row) => row.type === "event"))
      legacy = true
      yield* Effect.tryPromise(() => session.entries.reload())
      assert.deepInclude(
        [...session.entries.values()].find((row) => row.type === "event"),
        {
          event: dispute,
          messageId: userId
        }
      )
      legacy = false
      yield* Effect.tryPromise(() => session.entries.reload())
      yield* until(() => cursors.length === 3)
      assert.deepStrictEqual(cursors, [0, 0, 2])
    })
  )

  it.effect("restarts a cleaned-up list when a transcript is opened", () =>
    Effect.gen(function* () {
      let lists = 0
      const { client, session } = yield* fakeManager(
        {
          SessionListUpdates: () =>
            Stream.concat(Stream.succeed(listReady(String(++lists))), Stream.never)
        },
        asyncListWrap()
      )
      yield* Effect.tryPromise(() => client.sessions.preload())
      yield* Effect.tryPromise(() => client.sessions.cleanup())
      assert.strictEqual(client.listState.getSnapshot().status, "stopped")
      yield* Effect.tryPromise(() => session.entries.preload())
      assert.strictEqual(client.listState.getSnapshot().position?.storeId, "2")
      assert.strictEqual(session.state.getSnapshot().status, "live")
    })
  )

  it.effect("waits for a list reload before opening a transcript", () =>
    Effect.gen(function* () {
      const restarting = Promise.withResolvers<void>()
      let starts = 0
      let reads = 0
      const { client, session } = yield* fakeManager(
        {
          SessionListUpdates: () => Stream.concat(Stream.succeed(listReady("a")), Stream.never),
          GetSession: () => {
            reads++
            return Effect.succeed(summary)
          }
        },
        asyncListWrap(() => (++starts === 1 ? Promise.resolve() : restarting.promise))
      )
      yield* Effect.tryPromise(() => client.sessions.preload())
      const reload = yield* Effect.forkChild(
        Effect.tryPromise(() => client.sessions.reload()),
        {
          startImmediately: true
        }
      )
      assert.strictEqual(client.listState.getSnapshot().status, "stopped")
      session.entries.startSyncImmediate()
      yield* TestClock.adjust(250)
      assert.strictEqual(reads, 0)
      assert.strictEqual(session.state.getSnapshot().status, "connecting")
      restarting.resolve()
      yield* Fiber.join(reload)
      yield* Effect.tryPromise(() => session.entries.preload())
      assert.strictEqual(reads, 1)
      assert.strictEqual(session.state.getSnapshot().status, "live")
    })
  )

  it.effect("recovers transcripts by retrying a rejected session-list commit", () =>
    Effect.gen(function* () {
      const updates = yield* Queue.unbounded<SessionListUpdate>()
      let lists = 0
      let reject = false
      const { client, session } = yield* fakeManager(
        {
          SessionListUpdates: () =>
            ++lists === 1
              ? Stream.fromQueue(updates)
              : Stream.concat(Stream.succeed(listReady("b")), Stream.never),
          GetSession: () => Effect.succeed({ ...summary, headCursor: 2 }),
          SessionUpdates: ({ afterCursor }) =>
            Stream.concat(
              Stream.fromArray(
                (lists === 1
                  ? [event(1, idle), notice]
                  : [event(1, piece("new")), event(2, idle)]
                ).slice(afterCursor)
              ),
              Stream.never
            )
        },
        asyncListWrap(undefined, () => reject)
      )
      yield* Queue.offer(updates, listReady("a"))
      yield* Effect.tryPromise(() => session.entries.preload())
      assert.isTrue(session.entries.has("notice:2"))
      reject = true
      yield* Queue.offer(updates, { type: "session", revision: 2, session: summary })
      yield* until(() => client.listState.getSnapshot().status === "failed")
      yield* until(() => session.state.getSnapshot().status === "retrying")
      assert.isTrue(session.entries.has("notice:2"))

      const waiting = client.session(SessionId.make("01960000-1111-7111-8111-111111111199"))
      waiting.entries.startSyncImmediate()
      yield* TestClock.adjust(249)
      assert.strictEqual(lists, 1)
      assert.strictEqual(waiting.state.getSnapshot().status, "connecting")
      assert.strictEqual(session.state.getSnapshot().status, "retrying")
      reject = false
      yield* TestClock.adjust(1)
      yield* until(() => lists === 2)
      yield* until(
        () =>
          session.state.getSnapshot().status === "live" &&
          waiting.state.getSnapshot().status === "live"
      )
      assert.isFalse(session.entries.has("notice:2"))
      for (const view of [session, waiting]) {
        assert.deepInclude(view.entries.base.get("message:answer"), { content: [text("new")] })
      }
    })
  )

  it.effect("retries a failed projects sync with increasing backoff", () =>
    Effect.gen(function* () {
      let reads = 0
      const { client } = yield* fakeManager(
        {
          ListProjects: () =>
            Effect.succeed([{ id: projectId, name: String(++reads), path: "/src", createdAt: 0 }])
        },
        asyncListWrap(undefined, () => reads < 3, "projects")
      )
      client.projects.startSyncImmediate()
      yield* until(() => client.projectState.getSnapshot().status === "failed")
      yield* TestClock.adjust(249)
      assert.strictEqual(reads, 1)
      yield* TestClock.adjust(1)
      yield* until(() => reads === 2 && client.projectState.getSnapshot().status === "failed")
      yield* TestClock.adjust(499)
      assert.strictEqual(reads, 2)
      yield* TestClock.adjust(1)
      yield* until(() => client.projectState.getSnapshot().status === "live")
      assert.strictEqual(reads, 3)
      assert.strictEqual(client.projects.get(projectId)?.name, "3")
    })
  )

  it.effect(
    "seeds both cursors from committed metadata and discards a replaced store's transcript",
    () =>
      Effect.gen(function* () {
        const lists: (SessionListCursor | undefined)[] = []
        const logs: number[] = []
        let storeId = "first"
        const { client, session } = yield* fakeManager(
          {
            SessionListUpdates: ({ after }) => {
              lists.push(after)
              return Stream.concat(
                Stream.succeed({
                  type: "caught_up",
                  snapshot: after?.storeId !== storeId,
                  cursor: { storeId, revision: 1 }
                } as const),
                Stream.never
              )
            },
            GetSession: () => Effect.succeed({ ...summary, headCursor: 2 }),
            SessionUpdates: ({ afterCursor = 0 }) => {
              logs.push(afterCursor)
              return Stream.concat(
                storeId === "first"
                  ? Stream.fromArray([event(1, idle), notice].slice(afterCursor))
                  : Stream.make(event(1, piece("new")), event(2, idle)),
                Stream.never
              )
            }
          },
          (options) => options
        )
        yield* Effect.tryPromise(() => session.entries.preload())
        assert.isTrue(session.entries.has("notice:2"))
        yield* Effect.tryPromise(() => client.sessions.reload())
        yield* Effect.tryPromise(() => session.entries.reload())
        assert.deepEqual(lists, [undefined, { storeId: "first", revision: 1 }])
        assert.deepEqual(logs, [0, 2])
        assert.isTrue(session.entries.has("notice:2"))
        storeId = "replacement"
        yield* Effect.tryPromise(() => client.sessions.reload())
        yield* Effect.tryPromise(() => session.entries.reload())
        assert.deepEqual(logs, [0, 2, 0])
        assert.isFalse(session.entries.has("notice:2"))
        assert.deepInclude(session.entries.base.get("message:answer"), { content: [text("new")] })
      })
  )

  it.effect("keeps hydrated rows when an unfinished message requires replay after zero", () =>
    Effect.gen(function* () {
      const rows = yield* Queue.unbounded<SessionUpdateEnvelope>()
      const logs: number[] = []
      const { session } = yield* fakeManager(
        {
          SessionListUpdates: () =>
            Stream.concat(
              Stream.succeed({
                type: "caught_up",
                snapshot: true,
                cursor: { storeId: "a", revision: 1 }
              } as const),
              Stream.never
            ),
          GetSession: () => Effect.succeed({ ...summary, headCursor: 2 }),
          SessionUpdates: ({ afterCursor = 0 }) => {
            logs.push(afterCursor)
            return logs.length === 1
              ? Stream.concat(Stream.make(event(1, piece("open")), notice), Stream.never)
              : Stream.fromQueue(rows)
          }
        },
        (options) => options
      )
      yield* Effect.tryPromise(() => session.entries.preload())
      assert.isTrue(session.entries.has("notice:2"))
      const reloading = yield* Effect.forkChild(Effect.tryPromise(() => session.entries.reload()))
      yield* until(() => logs.length === 2)
      yield* Queue.offer(rows, event(1, piece("open")))
      yield* until(() => session.progress.getSnapshot().position.cursor === 1)
      assert.isTrue(session.entries.has("notice:2"))
      yield* Queue.offer(rows, notice)
      yield* Fiber.join(reloading)
      assert.deepEqual(logs, [0, 0])
      assert.deepInclude(session.progress.getSnapshot().position.inFlight[0], {
        content: [text("open")]
      })
      assert.strictEqual(session.entries.size, 1)
    })
  )
})
