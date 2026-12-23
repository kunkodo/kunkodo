// Several machines on one built Coordinator, each an Agent Manager with a data
// directory of its own, and a Coordinator whose change log becomes another:
// whose sessions, events and cursors are whose only shows between the
// processes (team-coordinator 0004).
import { assert, it } from "@effect/vitest"
import type { EntryId, SessionId, WorkstreamId } from "@kunkodo/protocol"
import { Effect, type Scope, Stream } from "effect"
import { readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { text } from "../src/test/TestManager.ts"
import {
  type BuiltServer,
  type Client,
  connect,
  connectAsManager,
  connectCoordinator,
  enrolMachine,
  follow,
  isEnd,
  textOf
} from "./support/BuiltServer.ts"
import { inPlace, type Place } from "./support/Place.ts"

const e2e = <E>(name: string, test: (place: Place) => Effect.Effect<void, E, Scope.Scope>) =>
  it.live(name, () => inPlace(name, test))

type Coordinator = Effect.Success<ReturnType<typeof connectCoordinator>>

const createWorkstream = (coordinator: Coordinator, title: string) =>
  Effect.map(
    coordinator.CreateWorkstream({ title, idempotencyKey: title }),
    ({ workstream }) => workstream.id
  )

/** A session whose agent, with full access, wrote a decision in the workstream, which it follows. */
const decide = Effect.fnUntraced(function* (
  client: Client,
  { repository }: Place,
  workstreamId: WorkstreamId
) {
  const project = yield* client.RegisterProject({ name: "project", path: repository.path })
  const call = {
    workstreamId,
    choice: "Use SQLite.",
    rationale: "It is everywhere.",
    optionsRejected: "Files.",
    authority: "own-call",
    needsReview: false
  }
  const session = yield* client.CreateSession({
    projectId: project.id,
    agent: "codex",
    checkout: "shared",
    mode: "full-access",
    firstPrompt: {
      prompt: text(`mcp write_decision ${JSON.stringify(call)}`),
      idempotencyKey: "decide",
      workstream: { type: "existing", workstreamId }
    }
  })
  const said = textOf(yield* follow(client, session.id, 0, isEnd))
  assert.notMatch(said, /^error:/)
  return session.id
})

/** The engineer disputes a decision and has the sessions that follow it told. */
const disputes = (coordinator: Coordinator, workstreamId: WorkstreamId) => {
  let count = 0
  return (decisionId: EntryId) =>
    coordinator.WriteEntry({
      workstreamId,
      entry: { type: "review", verdict: "dispute", targets: [decisionId], text: "Why?" },
      tellAgent: true,
      idempotencyKey: `dispute ${++count}`
    })
}

/** Waits until the session's agent has answered an event, and returns all that it was told of. */
const told = Effect.fnUntraced(function* (client: Client, sessionId: SessionId, count: number) {
  let ends = 0
  const log = yield* follow(client, sessionId, 0, (entry) => isEnd(entry) && ++ends > count)
  return log.flatMap(({ update }) =>
    update.sessionUpdate === "user_message" &&
    update.origin?.type === "event" &&
    update.origin.event.type === "decision_disputed"
      ? [update.origin.event.decisionId]
      : []
  )
})

const stop = Effect.fnUntraced(function* (server: BuiltServer) {
  server.signal("SIGTERM")
  yield* server.exited
})

e2e("keeps the sessions and events of two machines on one Coordinator apart", (place) =>
  Effect.gen(function* () {
    const running = yield* place.startCoordinator
    const coordinator = yield* connectCoordinator(running)
    const credential = yield* enrolMachine(running, coordinator, "Laptop")
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Shared",
      idempotencyKey: "shared"
    })
    const own = yield* place.start
    const laptop = yield* place.startOnMachine("laptop", credential)
    const [ownClient, laptopClient] = [yield* connect(own), yield* connect(laptop)]
    const ownSession = yield* decide(ownClient, place, workstream.id)
    const laptopSession = yield* decide(laptopClient, place, workstream.id)
    const { entries } = yield* coordinator.ListEntries({ workstreamId: workstream.id })
    const decisionOf = (sessionId: SessionId) => {
      const found = entries.find(
        ({ body, session }) => body.type === "decision" && session?.id === sessionId
      )
      assert(found !== undefined)
      return found.id
    }
    const [ownDecision, laptopDecision] = [decisionOf(ownSession), decisionOf(laptopSession)]
    const dispute = disputes(coordinator, workstream.id)

    // Each hears of its own decision's dispute, through its own Agent Manager.
    yield* dispute(ownDecision)
    yield* dispute(laptopDecision)
    assert.deepStrictEqual(yield* told(ownClient, ownSession, 1), [ownDecision])
    assert.deepStrictEqual(yield* told(laptopClient, laptopSession, 1), [laptopDecision])

    // With neither there to take them, what the Coordinator sends to each.
    yield* stop(own)
    yield* stop(laptop)
    yield* dispute(ownDecision)
    yield* dispute(laptopDecision)
    yield* dispute(ownDecision)
    yield* dispute(laptopDecision)
    const asOwn = yield* connectAsManager(running)
    const asLaptop = yield* connectAsManager(running, credential)
    const streamed = (manager: typeof asOwn) =>
      manager.Events({}).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.map((found) => found.map(({ record }) => record))
      )
    const forOwn = yield* streamed(asOwn)
    const forLaptop = yield* streamed(asLaptop)
    const sessionsOf = (records: typeof forOwn) =>
      records.map(({ subscriber }) => subscriber.type === "session" && subscriber.sessionId)
    assert.deepStrictEqual(sessionsOf(forOwn), [ownSession, ownSession])
    assert.deepStrictEqual(sessionsOf(forLaptop), [laptopSession, laptopSession])

    // And neither can write for the other's session, or settle its events.
    for (const [manager, sessionId, event] of [
      [asLaptop, ownSession, forOwn[0]!],
      [asOwn, laptopSession, forLaptop[0]!]
    ] as const) {
      const written = yield* manager
        .WriteSessionEntry({
          session: { id: sessionId, turn: 1 },
          agent: "Codex",
          workstreamId: workstream.id,
          entry: { type: "note", text: "Not mine." },
          idempotencyKey: "theirs"
        })
        .pipe(Effect.flip)
      assert.strictEqual(written._tag, "SessionNotOnMachine")
      const reported = yield* manager
        .ReportEventDelivery({
          sessionId,
          eventId: event.id,
          outcome: { type: "delivered" },
          idempotencyKey: "theirs"
        })
        .pipe(Effect.flip)
      assert.strictEqual(reported._tag, "SessionNotOnMachine")
    }

    // Back again, the laptop takes up what waited for it, and no more.
    const back = yield* connect(yield* place.startOnMachine("laptop", credential))
    assert.deepStrictEqual(yield* told(back, laptopSession, 3), [
      laptopDecision,
      laptopDecision,
      laptopDecision
    ])
  })
)

e2e("starts again from the log of a Coordinator whose database was made anew", (place) =>
  Effect.gen(function* () {
    const running = yield* place.startCoordinator
    const before = yield* connectCoordinator(running)
    // A long log, so that the reader's cursor is far past the next one's end.
    for (let n = 0; n < 40; n++) yield* createWorkstream(before, `Workstream ${n}`)
    const first = yield* createWorkstream(before, "First")
    const client = yield* connect(yield* place.start)
    const closed = yield* decide(client, place, first)
    yield* client.CloseSession({ sessionId: closed })
    const { id: projectId } = (yield* client.ListProjects({}))[0]!
    const { id: sessionId } = yield* client.CreateSession({
      projectId,
      agent: "codex",
      checkout: "shared"
    })
    /** Has the session follow a decision of the engineer's, and be told of its dispute. */
    const tell = Effect.fnUntraced(function* (
      coordinator: Coordinator,
      workstreamId: WorkstreamId
    ) {
      yield* coordinator.AttachSession({ sessionId, workstreamId, idempotencyKey: "attach" })
      const { entry } = yield* coordinator.WriteEntry({
        workstreamId,
        entry: {
          type: "decision",
          choice: "Use Postgres.",
          optionsRejected: "",
          rationale: "For a team.",
          authority: "own-call",
          needsReview: false,
          supersedes: [],
          links: []
        },
        idempotencyKey: "decision"
      })
      yield* coordinator.Subscribe({
        sessionId,
        target: { type: "decision", workstreamId, decisionId: entry.id },
        idempotencyKey: "follow"
      })
      yield* disputes(coordinator, workstreamId)(entry.id)
      return entry.id
    })
    const firstDecision = yield* tell(before, first)
    assert.deepStrictEqual(yield* told(client, sessionId, 0), [firstDecision])
    const { changeLogId } = yield* before.Health()

    yield* stop(running)
    const files = readdirSync(running.dataDir).filter((name) => name.includes(".sqlite"))
    assert.isAbove(files.length, 0)
    for (const name of files) rmSync(join(running.dataDir, name))
    const after = yield* connectCoordinator(yield* place.startCoordinator)
    const { changeLogId: renewed } = yield* after.Health()
    assert.isDefined(renewed)
    assert.notStrictEqual(renewed, changeLogId)

    const second = yield* createWorkstream(after, "Second")
    const secondDecision = yield* tell(after, second)
    assert.deepStrictEqual(yield* told(client, sessionId, 1), [firstDecision, secondDecision])
    // The closure from before is reported to the new log too.
    yield* after.AttachSession({
      sessionId: closed,
      workstreamId: second,
      idempotencyKey: "attach closed"
    })
    const refused = yield* after
      .Subscribe({
        sessionId: closed,
        target: { type: "decision", workstreamId: second, decisionId: secondDecision },
        idempotencyKey: "follow closed"
      })
      .pipe(Effect.flip)
    assert.strictEqual(refused._tag, "SessionClosed")
  })
)
