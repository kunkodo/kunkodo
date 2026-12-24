// Several machines on one built Coordinator, each an Agent Manager with a data
// directory of its own, and a Coordinator whose change log becomes another:
// whose sessions, events and cursors are whose only shows between the
// processes (team-coordinator 0004).
import { assert, it } from "@effect/vitest"
import { createClient } from "@kunkodo/client"
import {
  type EnablementId,
  type EntryId,
  makeLink,
  type SessionId,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Redacted, type Scope, Stream } from "effect"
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
  textOf,
  tokenOf,
  until,
  urlOf
} from "./support/BuiltServer.ts"
import {
  forgeToken,
  forgeWriteToken,
  githubIssue,
  openFakeForge,
  teammate,
  teammateWriteToken,
  writer
} from "./support/FakeForge.ts"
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

e2e("disconnects a running Agent Manager when its machine is revoked", (place) =>
  Effect.gen(function* () {
    const running = yield* place.startCoordinator
    const coordinator = yield* connectCoordinator(running)
    const workstreamId = yield* createWorkstream(coordinator, "Shared before revocation")
    const credential = yield* enrolMachine(running, coordinator, "Laptop", "Grace")
    const laptop = yield* place.startOnMachine("laptop", credential)
    const client = yield* connect(laptop)
    const sessionId = yield* decide(client, place, workstreamId)
    const { entries } = yield* coordinator.ListEntries({ workstreamId })
    const decision = entries.find(
      ({ body, session }) => body.type === "decision" && session?.id === sessionId
    )
    assert(decision)
    yield* disputes(coordinator, workstreamId)(decision.id)
    // An event through the existing connection proves it was up.
    assert.deepStrictEqual(yield* told(client, sessionId, 1), [decision.id])
    assert.notInclude(laptop.said(), "The Coordinator event stream ended")

    const { machine } = yield* coordinator.RevokeMachine({
      machineId: credential.machineId,
      idempotencyKey: "revoke laptop"
    })
    assert.isDefined(machine.revoked)
    // The first loss is logged at debug level. A warning after a failed
    // reconnect proves the established reader lost its connection.
    yield* until(() => laptop.said().includes("The Coordinator event stream ended")).pipe(
      Effect.timeout("10 seconds")
    )
    assert.isTrue(laptop.running())
    assert.strictEqual((yield* client.Health()).status, "ok")
    const [project] = yield* client.ListProjects({})
    assert(project)
    const created = yield* client.CreateSession({
      projectId: project.id,
      agent: "codex",
      checkout: "shared",
      firstPrompt: {
        prompt: text("say Still local"),
        idempotencyKey: "local after revocation",
        workstream: { type: "existing", workstreamId }
      }
    })
    assert.deepStrictEqual(created.workstream, { type: "failed", reason: "challenge" })
    assert.strictEqual(textOf(yield* follow(client, created.id, 0, isEnd)), "Still local")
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

e2e("replays and follows a teammate's transcript through their Coordinator", (place) =>
  Effect.gen(function* () {
    const running = yield* place.startCoordinator
    const coordinator = yield* connectCoordinator(running)
    const credential = yield* enrolMachine(running, coordinator, "Laptop", "Grace")
    const asLaptop = yield* connectCoordinator(running, credential)
    const [first, second] = [
      yield* createWorkstream(coordinator, "First"),
      yield* createWorkstream(coordinator, "Second")
    ]
    const own = yield* place.start
    const laptop = yield* place.startOnMachine("laptop", credential)
    const editor = yield* connect(laptop)
    const project = yield* editor.RegisterProject({ name: "project", path: place.repository.path })
    const session = yield* editor.CreateSession({
      projectId: project.id,
      agent: "codex",
      checkout: "shared",
      firstPrompt: { prompt: text("say Before attachment"), idempotencyKey: "first" }
    })
    const original = yield* follow(editor, session.id, 0, isEnd)
    const cursor = original.at(-1)!.cursor
    const input = { sessionId: session.id, limit: 100 }
    assert.strictEqual(
      (yield* coordinator.ReadTranscript(input).pipe(Effect.flip))._tag,
      "SessionNotFound"
    )
    yield* asLaptop.AttachSession({
      sessionId: session.id,
      workstreamId: first,
      idempotencyKey: "attach"
    })

    const browser = createClient({
      url: urlOf(own),
      token: yield* tokenOf(own),
      coordinator: {
        url: `ws://127.0.0.1:${running.port}/rpc/client`,
        token: yield* tokenOf(running)
      }
    })
    yield* Effect.addFinalizer(() => Effect.tryPromise(browser.dispose).pipe(Effect.orDie))
    const view = browser.session(session.id)
    view.entries.startSyncImmediate()
    const position = () => view.progress.getSnapshot().position
    yield* until(() => position().cursor >= cursor)
    assert.isTrue(position().remote)
    const firstPage = yield* coordinator.ReadTranscript(input)
    assert.deepStrictEqual(
      firstPage.updates.map(({ cut, ...update }) => {
        assert.isNull(cut)
        return update
      }),
      original
    )

    const other = yield* connectAsManager(running)
    const denied = yield* other
      .UploadTranscript({
        sessionId: session.id,
        updates: [
          {
            cursor: cursor + 1,
            timestamp: 1,
            updateJson: '{"sessionUpdate":"notice","severity":"info","title":"Wrong machine"}',
            cut: null
          }
        ]
      })
      .pipe(Effect.flip)
    assert.strictEqual(denied._tag, "SessionNotOnMachine")

    yield* asLaptop.AttachSession({
      sessionId: session.id,
      workstreamId: second,
      idempotencyKey: "move"
    })
    yield* editor.PromptSession({
      sessionId: session.id,
      prompt: text("say After the move"),
      idempotencyKey: "second"
    })
    const live = yield* follow(editor, session.id, cursor, isEnd)
    const liveCursor = live.at(-1)!.cursor
    yield* until(() => position().cursor >= liveCursor)
    const moved = yield* coordinator.ReadTranscript({ ...input, afterCursor: cursor })
    assert.deepStrictEqual(
      moved.updates.map(({ cut: _cut, ...update }) => update),
      live
    )

    yield* stop(running)
    yield* editor.PromptSession({
      sessionId: session.id,
      prompt: text("say While offline"),
      idempotencyKey: "third"
    })
    const offline = yield* follow(editor, session.id, liveCursor, isEnd)
    yield* stop(laptop)
    const back = yield* connectCoordinator(yield* place.startCoordinator)
    yield* place.startOnMachine("laptop", credential)
    yield* until(() => position().cursor >= offline.at(-1)!.cursor)
    const retained = yield* back.ReadTranscript({ ...input, afterCursor: liveCursor })
    assert.deepStrictEqual(
      retained.updates.map(({ cut: _cut, ...update }) => update),
      offline
    )
  })
)

it.live("runs a workflow on a teammate's comment, and never on its enabler's own", () =>
  Effect.gen(function* () {
    const forge = yield* openFakeForge
    yield* inPlace(
      "teammates",
      (place) =>
        Effect.gen(function* () {
          const running = yield* place.startCoordinator
          const coordinator = yield* connectCoordinator(running)
          const credential = yield* enrolMachine(running, coordinator, "Laptop", "Grace")
          const { members } = yield* coordinator.ListMembers({})
          const grace = members.find(({ name }) => name === "Grace")!
          const enabler = members.find(({ id }) => id !== grace.id)!
          const named = ({ id, name }: typeof grace) => ({ id, name })

          const own = yield* connect(yield* place.start)
          const laptop = yield* connect(yield* place.startOnMachine("laptop", credential))
          const github = { provider: "github", host: "github.com" } as const
          yield* coordinator.SetForgeToken({ ...github, token: Redacted.make(forgeToken) })
          yield* own.SetForgeWriteToken({ ...github, token: Redacted.make(forgeWriteToken) })
          yield* laptop.SetForgeWriteToken({ ...github, token: Redacted.make(teammateWriteToken) })

          const { workstream } = yield* coordinator.CreateWorkstream({
            title: "Answer the issue",
            links: [makeLink({ target: githubIssue.url })],
            idempotencyKey: "answer"
          })
          const project = { name: "project", path: place.repository.path }
          const { id: projectId } = yield* own.RegisterProject(project)
          const onLaptop = yield* laptop.RegisterProject(project)
          const session = { projectId, agent: "codex", checkout: "shared" } as const
          const follower = yield* own.CreateSession(session)
          yield* coordinator.AttachSession({
            sessionId: follower.id,
            workstreamId: workstream.id,
            idempotencyKey: "attach"
          })
          yield* coordinator.Subscribe({
            sessionId: follower.id,
            target: { type: "forge_item", workstreamId: workstream.id, url: githubIssue.url },
            idempotencyKey: "follow"
          })

          /** The authors of the last `count` comments that were events of the type, once so many were. */
          const authors = Effect.fnUntraced(function* (
            type: "event" | "workflow_event",
            count: number
          ) {
            while (true) {
              const { changes } = yield* coordinator.ReadChanges({ limit: 1000 })
              const records = new Map(
                changes.flatMap(({ change }) =>
                  change.type === type && change.record.event.type === "forge_comment_added"
                    ? [[change.record.id, change.record] as const]
                    : []
                )
              )
              const settled = [...records.values()].filter(
                ({ delivery }) => delivery.type !== "pending"
              )
              if (settled.length >= count)
                return settled.slice(-count).map(({ event, delivery }) => {
                  assert(event.type === "forge_comment_added")
                  const { login, trust, member } = event.author
                  return {
                    login,
                    trust,
                    member,
                    delivery: delivery.type === "undelivered" ? delivery.reason : delivery.type
                  }
                })
              yield* Effect.sleep("100 millis")
            }
          })
          const byLogin = (found: Effect.Success<ReturnType<typeof authors>>) =>
            found.toSorted((a, b) => String(a.login).localeCompare(String(b.login)))
          const bothComment = Effect.sync(() => {
            for (const account of [teammate, writer])
              forge.comment({ ...account, association: "NONE" }, `${account.login} was here.`)
          })
          const asMembers = [
            { login: teammate.login, trust: "engineer", member: named(grace) },
            { login: writer.login, trust: "engineer", member: named(enabler) }
          ] as const

          // Until both machines' accounts are known, which nothing else shows. The
          // session is told of both, its own engineer's too.
          for (let count = 2; ; count += 2) {
            yield* bothComment
            const heard = byLogin((yield* authors("event", count)).slice(-2))
            if (heard.some(({ member }) => member === undefined)) continue
            assert.deepStrictEqual<unknown>(
              heard,
              asMembers.map((author) => ({ ...author, delivery: "delivered" }))
            )
            break
          }
          // Not the workflow's news: it is enabled after them.
          yield* bothComment

          const author = yield* own.CreateSession({ ...session, mode: "full-access" })
          const definition = {
            trigger: { type: "event", kinds: ["forge_comment_added"] },
            steps: [
              {
                id: "answer",
                type: "agent",
                agent: "codex",
                mode: "workspace",
                prompt: "say On it.",
                session: "new"
              }
            ]
          }
          yield* own.PromptSession({
            sessionId: author.id,
            prompt: text(`mcp write_workflow ${JSON.stringify({ name: "Answer", definition })}`)
          })
          const said = textOf(yield* follow(own, author.id, 0, isEnd))
          assert.notMatch(said, /^error:/)
          const { workflowId, version } = JSON.parse(said)
          const library = yield* coordinator.GetWorkflow({ workflowId })
          assert.deepStrictEqual(library.version.member, named(enabler))

          /** Has a machine enable the workflow, and waits for the Coordinator's word on it. */
          const enable = Effect.fnUntraced(function* (client: Client, inProject: typeof projectId) {
            const { enablement } = yield* client.EnableWorkflow({
              workflowId,
              version,
              projectId: inProject,
              workstreamId: workstream.id,
              idempotencyKey: "enable"
            })
            const find = (id: EnablementId) =>
              Effect.map(client.ListWorkflowEnablements({}), ({ enablements }) =>
                enablements.find((found) => found.id === id && !found.syncing)
              )
            while (true) {
              const settled = yield* find(enablement.id)
              if (settled !== undefined) return settled
              yield* Effect.sleep("50 millis")
            }
          })
          assert.isUndefined((yield* enable(own, projectId)).syncError)
          // One event would run it on both machines.
          const refused = yield* enable(laptop, onLaptop.id)
          assert.include(refused.syncError, `${enabler.name} has it enabled`)

          yield* bothComment
          assert.deepStrictEqual<unknown>(byLogin(yield* authors("workflow_event", 2)), [
            { ...asMembers[0], delivery: "delivered" },
            { ...asMembers[1], delivery: "own_write" }
          ])
          const { runs } = yield* own.ListWorkflowRuns({})
          assert.deepStrictEqual(
            runs.map(({ run: { trigger } }) =>
              trigger.type === "event" && trigger.event.type === "forge_comment_added"
                ? trigger.event.author.member
                : undefined
            ),
            [named(grace)]
          )
          assert.deepStrictEqual((yield* laptop.ListWorkflowRuns({})).runs, [])
        }),
      {
        environment: {
          KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({ "github.com": forge.origin }),
          KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
        }
      }
    )
  })
)

it.live("never has two members' workflows answer each other's comments", () =>
  Effect.gen(function* () {
    const forge = yield* openFakeForge
    yield* inPlace(
      "answers",
      (place) =>
        Effect.gen(function* () {
          const running = yield* place.startCoordinator
          const coordinator = yield* connectCoordinator(running)
          const credential = yield* enrolMachine(running, coordinator, "Laptop", "Grace")
          const github = { provider: "github", host: "github.com" } as const
          yield* coordinator.SetForgeToken({ ...github, token: Redacted.make(forgeToken) })
          const { workstream } = yield* coordinator.CreateWorkstream({
            title: "Answer the issue",
            links: [makeLink({ target: githubIssue.url })],
            idempotencyKey: "answer"
          })
          /** Has a member's machine write and enable a workflow that answers each comment. */
          const answering = Effect.fnUntraced(function* (
            server: BuiltServer,
            token: string,
            name: string
          ) {
            const client = yield* connect(server)
            yield* client.SetForgeWriteToken({ ...github, token: Redacted.make(token) })
            const { id: projectId } = yield* client.RegisterProject({
              name: "project",
              path: place.repository.path
            })
            const author = yield* client.CreateSession({
              projectId,
              agent: "codex",
              checkout: "shared",
              mode: "full-access"
            })
            const definition = {
              trigger: { type: "event", kinds: ["forge_comment_added"] },
              steps: [
                {
                  id: "post",
                  type: "write",
                  target: { type: "trigger_item" },
                  action: { type: "comment", text: `${name} is on it.` }
                }
              ]
            }
            yield* client.PromptSession({
              sessionId: author.id,
              prompt: text(`mcp write_workflow ${JSON.stringify({ name, definition })}`)
            })
            const said = textOf(yield* follow(client, author.id, 0, isEnd))
            assert.notMatch(said, /^error:/)
            const { workflowId, version } = JSON.parse(said)
            yield* client.EnableWorkflow({
              workflowId,
              version,
              projectId,
              workstreamId: workstream.id,
              idempotencyKey: "enable"
            })
            while (
              (yield* client.ListWorkflowEnablements({})).enablements.some(({ syncing }) => syncing)
            )
              yield* Effect.sleep("50 millis")
            return client
          })
          const clients = [
            yield* answering(yield* place.start, forgeWriteToken, "Own"),
            yield* answering(
              yield* place.startOnMachine("laptop", credential),
              teammateWriteToken,
              "Laptop's"
            )
          ]

          forge.comment({ id: 3, login: "visitor", association: "NONE" }, "Is it stable?")
          // Each workflow hears of the visitor's comment and of both answers.
          let settled: ReadonlyArray<{ readonly login: string | null; readonly outcome: string }>
          do {
            yield* Effect.sleep("100 millis")
            const { changes } = yield* coordinator.ReadChanges({ limit: 1000 })
            const records = new Map(
              changes.flatMap(({ change }) =>
                change.type === "workflow_event" ? [[change.record.id, change.record]] : []
              )
            )
            settled = [...records.values()].flatMap(({ event, delivery }) =>
              event.type !== "forge_comment_added" || delivery.type === "pending"
                ? []
                : [
                    {
                      login: event.author.login,
                      outcome: delivery.type === "undelivered" ? delivery.reason : delivery.type
                    }
                  ]
            )
          } while (settled.length < 6)
          const outcomes = settled.map(({ login, outcome }) => `${login}: ${outcome}`)
          assert.deepStrictEqual(outcomes.toSorted(), [
            `${teammate.login}: own_write`,
            `${teammate.login}: own_write`,
            "visitor: delivered",
            "visitor: delivered",
            `${writer.login}: own_write`,
            `${writer.login}: own_write`
          ])
          for (const client of clients)
            assert.lengthOf((yield* client.ListWorkflowRuns({})).runs, 1)
          assert.lengthOf(forge.writes, 2)
        }),
      {
        environment: {
          KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({ "github.com": forge.origin }),
          KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
        }
      }
    )
  })
)
