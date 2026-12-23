import { assert, layer } from "@effect/vitest"
import {
  EnablementId,
  EventId,
  makeLink,
  ManagerId,
  type SessionId,
  ToolCallId,
  WorkflowRunId
} from "@kunkodo/protocol"
import { Effect, Stream } from "effect"
import { ChangeLog } from "./ChangeLog.ts"
import { EventStore } from "./EventStore.ts"
import type { OwningMachine } from "./SessionMachines.ts"
import { dialects } from "./test/Dialects.ts"
import {
  enrolledMachine,
  managed,
  newSessionId,
  storesOn,
  workflowDefinition
} from "./test/TestStores.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

const engineer = { type: "person", name: "Ada" } as const
let keys = 0
const key = () => `key-${++keys}`
const asMember = (machine: OwningMachine) =>
  ({ scope: { client: true }, machine, key: key() }) as const
const pullRequest = "https://github.com/kunkodo/kunkodo/pull/8"

const decision = {
  type: "decision",
  choice: "Use SQLite.",
  optionsRejected: "",
  rationale: "Everywhere.",
  authority: "own-call",
  needsReview: false,
  supersedes: [],
  links: []
} as const

const headOfLog = Effect.flatMap(ChangeLog, (log) => log.readHead)

let enablements = 0
const newEnablement = () =>
  EnablementId.make(`01a27717-87aa-7000-8002-${String(++enablements).padStart(12, "0")}`)

// Both machines claim it at enrolment: it says nothing of whose anything is.
const managerId = ManagerId.make("0f".repeat(16))

/** Two enrolled machines, and a session of each and of the Coordinator's own in one workstream. */
const setup = Effect.gen(function* () {
  const store = yield* WorkstreamStore
  const laptop = yield* enrolledMachine("Laptop", managerId)
  const desktop = yield* enrolledMachine("Desktop", managerId)
  const { workstream } = yield* store.createWorkstream(asMember(null), { title: "Shared" })
  const start = Effect.fnUntraced(function* (machine: OwningMachine) {
    const id = newSessionId()
    yield* store.attachStartedSession(managed(key(), machine), id, workstream.id)
    return id
  })
  return {
    store,
    workstreamId: workstream.id,
    laptop,
    desktop,
    onLaptop: yield* start(laptop),
    onDesktop: yield* start(desktop),
    onOwn: yield* start(null)
  }
})

const enable = Effect.fnUntraced(function* (
  machine: OwningMachine,
  session: SessionId,
  workstreamId: Effect.Success<typeof setup>["workstreamId"]
) {
  const events = yield* EventStore
  const { workflow } = yield* (yield* WorkflowStore).writeVersion(managed(key(), machine), {
    session: { id: session, turn: 1 },
    agent: "Claude",
    definition: workflowDefinition(`Workflow ${key()}`, {
      type: "event",
      kinds: ["decision_disputed"]
    })
  })
  const enablement = { managerId, enablementId: newEnablement(), workflowId: workflow.id }
  yield* events.subscribeWorkflow(managed(key(), machine), {
    ...enablement,
    expectedRevision: 0,
    version: 1,
    workstreamId,
    createdBy: engineer
  })
  return enablement
})

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true })(name, (it) => {
    it.effect("gives each machine its own sessions' and enablements' events alone", () =>
      Effect.gen(function* () {
        const { store, workstreamId, laptop, desktop, onLaptop, onDesktop, onOwn } = yield* setup
        const events = yield* EventStore
        const written = yield* store.writeSessionEntry(managed(key(), laptop), {
          session: { id: onLaptop, turn: 1 },
          agent: "Claude",
          workstreamId,
          body: decision
        })
        // Every session follows the one decision, so each has an event of it.
        for (const [machine, sessionId] of [
          [desktop, onDesktop],
          [null, onOwn]
        ] as const) {
          yield* events.subscribe(managed(key(), machine), {
            sessionId,
            target: { type: "decision", workstreamId, decisionId: written.entry.id },
            createdBy: engineer
          })
        }
        const enabled = yield* enable(desktop, onDesktop, workstreamId)
        // Twice, for each stream to pass over the others' to one of its own.
        for (let n = 0; n < 2; n++) {
          yield* store.writeEntry(asMember(null), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [written.entry.id], text: "" },
            tellAgent: true
          })
        }
        const told = (machine: OwningMachine, count: number) =>
          events.pendingEvents({ machine, workflows: true }).pipe(
            Stream.take(count),
            Stream.runCollect,
            Effect.map((found) =>
              found.map(({ record: { subscriber } }) =>
                subscriber.type === "session"
                  ? subscriber.sessionId
                  : subscriber.type === "workflow"
                    ? subscriber.enablementId
                    : undefined
              )
            )
          )
        assert.deepStrictEqual(yield* told(laptop, 2), [onLaptop, onLaptop])
        assert.deepStrictEqual(yield* told(null, 2), [onOwn, onOwn])
        const both = [onDesktop, enabled.enablementId]
        assert.deepStrictEqual(yield* told(desktop, 4), [...both, ...both])
      })
    )

    it.effect("refuses every write for another machine's session, and keeps nothing of it", () =>
      Effect.gen(function* () {
        const { store, workstreamId, laptop, desktop, onLaptop } = yield* setup
        const events = yield* EventStore
        const library = yield* WorkflowStore
        const session = { id: onLaptop, turn: 1 }
        const stamp = { session, agent: "Claude", workstreamId }
        const own = managed("the first", laptop)
        const written = yield* store.writeSessionEntry(own, { ...stamp, body: decision })
        yield* store.writeEntry(asMember(null), {
          workstreamId,
          author: engineer,
          body: { type: "review", verdict: "dispute", targets: [written.entry.id], text: "" },
          tellAgent: true
        })
        const [event] = yield* events
          .pendingEvents({ machine: laptop })
          .pipe(Stream.take(1), Stream.runCollect)
        const [followed] = yield* events.listSubscriptions(onLaptop)
        const before = yield* headOfLog
        for (const machine of [desktop, null]) {
          const other = () => managed(key(), machine)
          const writes: Record<string, Effect.Effect<unknown, { readonly _tag: string }>> = {
            // The very key that the session's machine used: not its answer either.
            replay: store.writeSessionEntry({ ...own, machine }, { ...stamp, body: decision }),
            entry: store.writeSessionEntry(other(), { ...stamp, body: decision }),
            check: store.writeSessionCheck(other(), {
              ...stamp,
              body: { type: "check", checkedTurn: session, undeclared: "", results: [] }
            }),
            evidence: store.writeSessionEvidence(other(), {
              ...stamp,
              body: {
                type: "evidence",
                turn: session,
                decisions: [written.entry.id],
                lateDecisions: [],
                commits: [],
                files: [],
                diff: "",
                cut: false,
                tests: [],
                span: { fromCursor: 1, toCursor: 2 }
              } as never
            }),
            pointer: store.writeSessionPointer(other(), {
              ...stamp,
              body: {
                type: "pointer",
                turn: session,
                toolCallId: ToolCallId.make("call"),
                action: "commented",
                link: makeLink({ target: pullRequest }) as never
              }
            }),
            create: store.createSessionWorkstream(other(), onLaptop, { title: "Mine" }),
            start: store.attachStartedSession(other(), onLaptop, workstreamId, "checker"),
            subscribe: events.subscribe(other(), {
              sessionId: onLaptop,
              target: { type: "forge_item", workstreamId, url: pullRequest },
              createdBy: engineer
            }),
            unsubscribe: events.unsubscribe(other(), followed!.id, onLaptop),
            close: events.endSessionSubscriptions(other(), onLaptop),
            report: events.reportDelivery(other(), {
              sessionId: onLaptop,
              eventId: event!.record.id,
              outcome: { type: "delivered" }
            }),
            workflow: library.writeVersion(other(), {
              session,
              agent: "Claude",
              definition: workflowDefinition("Theirs")
            })
          }
          for (const [call, write] of Object.entries(writes)) {
            const error = yield* Effect.flip(write)
            assert.strictEqual(error._tag, "SessionNotOnMachine", call)
          }
        }
        assert.strictEqual(yield* headOfLog, before)
        assert.deepStrictEqual(
          yield* store.writeSessionEntry(own, { ...stamp, body: decision }),
          written
        )
      })
    )

    it.effect(
      "refuses every write for another machine's enablement, whatever it calls itself",
      () =>
        Effect.gen(function* () {
          const { store, workstreamId, laptop, desktop, onLaptop } = yield* setup
          const events = yield* EventStore
          const enabled = yield* enable(laptop, onLaptop, workstreamId)
          const before = yield* headOfLog
          for (const machine of [desktop, null]) {
            for (const write of [
              events.subscribeWorkflow(managed(key(), machine), {
                ...enabled,
                expectedRevision: 1,
                version: 1,
                workstreamId,
                createdBy: engineer
              }),
              events.endWorkflowSubscription(managed(key(), machine), {
                ...enabled,
                expectedRevision: 1,
                reason: "workflow_disabled"
              }),
              events.reportWorkflowDelivery(managed(key(), machine), {
                ...enabled,
                eventId: EventId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf37"),
                outcome: { type: "delivered" }
              }),
              store.writeWorkflowPointer(managed(key(), machine), {
                ...enabled,
                version: 1,
                workstreamId,
                body: {
                  run: {
                    managerId,
                    runId: WorkflowRunId.make("run"),
                    stepId: "post",
                    iteration: 1
                  },
                  action: { type: "commented" },
                  link: makeLink({ target: pullRequest }) as never
                }
              })
            ]) {
              assert.include(yield* Effect.flip(write as Effect.Effect<unknown, object>), {
                _tag: "EnablementMismatch",
                problem: "other_manager"
              })
            }
          }
          assert.strictEqual(yield* headOfLog, before)
        })
    )

    it.effect("gives a session to the first to write for it, if the write is made", () =>
      Effect.gen(function* () {
        const { store, workstreamId, laptop, desktop } = yield* setup
        const events = yield* EventStore
        // The app names a session that its Agent Manager has not told of yet.
        const attached = newSessionId()
        yield* store.attachSession(asMember(laptop), attached, workstreamId)
        const close = (machine: OwningMachine, sessionId: SessionId) =>
          events.endSessionSubscriptions(managed(key(), machine), sessionId)
        assert.strictEqual(
          (yield* Effect.flip(close(desktop, attached)))._tag,
          "SessionNotOnMachine"
        )
        // A teammate moves it, and it stays where it is.
        yield* store.detachSession(asMember(desktop), attached)
        yield* store.attachSession(asMember(desktop), attached, workstreamId)
        yield* close(laptop, attached)

        // A refused write leaves the session to whoever's it is.
        const refused = newSessionId()
        const started = yield* Effect.flip(
          store.writeSessionEntry(managed(key(), desktop), {
            session: { id: refused, turn: 1 },
            agent: "Claude",
            workstreamId,
            body: decision
          })
        )
        assert.strictEqual(started._tag, "SessionNotAttached")
        yield* close(laptop, refused)
        assert.strictEqual(
          (yield* Effect.flip(close(desktop, refused)))._tag,
          "SessionNotOnMachine"
        )
      })
    )
  })
}
