import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  type AgentKind,
  EntryId,
  NotSessionWorkstream,
  StoreError,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Layer, Option, Queue } from "effect"
import { TestClock } from "effect/testing"
import { CheckerStore } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import type { DriverUpdate } from "./AgentDriver.ts"
import type { PointerAction } from "./PointerActions.ts"
import { ClaudeMessages } from "./drivers/ClaudeMessages.ts"
import { CodexMessages } from "./drivers/CodexMessages.ts"
import { NativeIds } from "./drivers/NativeIds.ts"
import { Git } from "./Git.ts"
import { SessionManager } from "./SessionManager.ts"
import { Snapshots } from "./Snapshots.ts"
import { commitFile, seedRepository, tempFolder, testGit } from "./test/TestGit.ts"
import { PointersLive } from "./Pointers.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"
import { workstreamOf } from "./test/StaleEntries.ts"
import {
  ended,
  logged,
  managerAt,
  newSession,
  quiet,
  startTurn,
  text as said
} from "./test/TestManager.ts"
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
      assert.isNull(yield* store.pushBaseline({ sessionId: session.id, turn: 1 }))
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

// What each driver reports of one completed `createJiraIssue` call.
const createdIssue = (kind: AgentKind, site: string, emit: (update: DriverUpdate) => void) => {
  const input = { cloudId: site, projectKey: "OPS" }
  const result = JSON.stringify({
    id: "10012",
    key: "OPS-12",
    self: `https://${site}/rest/api/3/issue/10012`
  })
  if (kind === "claude") {
    const claude = new ClaudeMessages("/repo", new NativeIds(), emit)
    const name = "mcp__atlassian__createJiraIssue"
    claude.assistant({
      message: { id: "m", content: [{ type: "tool_use", id: "jira", name, input }] }
    })
    claude.user({
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "jira",
            is_error: false,
            content: [{ type: "text", text: result }]
          }
        ]
      }
    })
    return
  }
  new CodexMessages("/repo", new NativeIds(), emit, () => false).receive("item/completed", {
    item: {
      type: "mcpToolCall",
      id: "jira",
      server: "atlassian",
      tool: "createJiraIssue",
      arguments: input,
      status: "completed",
      result: { isError: false, content: [{ type: "text", text: result }] }
    }
  })
}

for (const kind of ["claude", "codex"] as const)
  it.effect(`writes ${kind}'s Jira issue at a site the engineer added`, () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const sent = yield* Queue.unbounded<Write>()
      let asked = 0
      const coordinator = fakeCoordinator(undefined, {
        ListJiraSites: () => {
          asked++
          return Effect.succeed({ hosts: ["jira.example.test"] })
        },
        FindSessionWorkstream: () => Effect.succeed({ workstream }),
        WriteSessionPointer: (write) => Queue.offer(sent, write).pipe(Effect.as(written(write)))
      })
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const session = yield* newSession({ agent: kind })
        const agent = yield* startTurn(session.id)
        // A site nobody added says nothing.
        createdIssue(kind, "other.example.test", (update) => agent.emit({ type: "update", update }))
        createdIssue(kind, "jira.example.test", (update) => agent.emit({ type: "update", update }))
        agent.emit(ended)
        const write = yield* Queue.take(sent)
        assert.deepStrictEqual(write.entry.link, {
          kind: "issue",
          target: "https://jira.example.test/browse/OPS-12"
        })
        assert.strictEqual(write.entry.action, "issue_opened")
        assert.strictEqual(asked, 1)
        // A turn with no call at Jira asks for no sites.
        yield* manager.prompt(session.id, said("Nothing at Jira."))
        yield* agent.nextTurn
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn", 2)
        assert.strictEqual(asked, 1)
      }).pipe(
        Effect.provide(
          PointersLive.pipe(
            Layer.provideMerge(managerAt(dataDir, Effect.void, coordinator, kind)),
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
          })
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

it.effect("stores a real quiet push while excluding idle and concurrent worktree pushes", () =>
  Effect.gen(function* () {
    const git = yield* Git
    const repo = yield* seedRepository
    const bare = yield* tempFolder
    const other = yield* tempFolder
    yield* git.run(bare, ["init", "--bare"])
    yield* git.run(repo, ["remote", "add", "origin", "git@github.com:team/repo.git"])
    yield* git.run(repo, ["worktree", "add", "-b", "another-session", other])
    const push = (folder: string, remote: string, branch: string) =>
      git.run(folder, [
        "-c",
        `remote.${remote}.pushurl=${bare}`,
        "push",
        "-q",
        remote,
        `HEAD:refs/heads/${branch}`
      ])
    const sent = yield* Deferred.make<void>()
    const writes: Write[] = []
    const coordinator = fakeCoordinator(undefined, {
      FindSessionWorkstream: () => Effect.succeed({ workstream }),
      WriteSessionPointer: (write) =>
        Effect.gen(function* () {
          writes.push(write)
          if (write.entry.toolCallId === "sentinel") yield* Deferred.succeed(sent, undefined)
          return written(write)
        })
    })
    const dataDir = yield* tempDataDir
    const snapshots = Snapshots.layerNoDeps.pipe(Layer.provide(testGit()))
    yield* Effect.gen(function* () {
      const manager = yield* SessionManager
      const project = yield* seedProject(repo)
      const session = yield* manager.create({
        projectId: project.id,
        checkout: "shared",
        agent: "claude"
      })
      const store = yield* CheckerStore
      const idleHead = yield* commitFile(repo, "idle.txt")
      yield* push(repo, "origin", "engineer")
      const agent = yield* startTurn(session.id)
      assert.deepStrictEqual(yield* store.pushBaseline({ sessionId: session.id, turn: 1 }), {
        "origin/engineer": idleHead
      })

      // The second worktree moves the same repository's tracking refs
      // during the active turn. Neither that SHA nor the idle update belongs here.
      yield* commitFile(other, "other.txt")
      yield* git.run(repo, ["remote", "rename", "origin", "delivery"])
      yield* push(other, "delivery", "another-session")
      const head = yield* commitFile(repo, "mine.txt")
      yield* push(repo, "delivery", "mine")
      const completed = (id: string, command: string, output: string) =>
        agent.emit({
          type: "update",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: ToolCallId.make(id),
            name: "Bash",
            status: "completed",
            rawInput: { command },
            rawOutput: output
          }
        })
      completed(
        "push",
        `cd "${repo}" && git remote rename origin delivery && git push -q delivery HEAD:mine`,
        ""
      )
      completed("unrelated", "git status && gh pr create", target.replace("/team/", "/unrelated/"))
      completed("wrong-directory", `cd "${other}" && gh pr create --fill`, target)
      completed("matched", `cd "${repo}" && gh pr create --fill`, target)
      completed("sentinel", "gh pr comment 12", `${target}#issuecomment-1`)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      yield* Deferred.await(sent)
      assert.isNull(yield* store.pushBaseline({ sessionId: session.id, turn: 1 }))
      assert.deepStrictEqual(
        writes.map(({ entry }) => [entry.toolCallId, entry.action, entry.link.target]),
        [
          ["push", "pushed", `https://github.com/team/repo/commit/${head}`],
          ["matched", "pull_request_opened", target],
          ["sentinel", "commented", target]
        ]
      )
    }).pipe(
      Effect.provide(
        PointersLive.pipe(
          Layer.provideMerge(managerAt(dataDir, Effect.void, coordinator, "claude", [], snapshots)),
          Layer.provide(coordinator)
        )
      )
    )
  }).pipe(Effect.provide(testGit()))
)

for (const { label, command, expected } of [
  {
    label: "literal cd and push",
    command: (repo: string) => `cd "${repo}" && git push`,
    expected: true
  },
  {
    label: "literal cd, commit and quiet push",
    command: (repo: string) =>
      `cd "${repo}" && git add -A && git commit -m work && git push -q origin main`,
    expected: true
  },
  {
    label: "cd followed by a bare newline",
    command: (repo: string) => `cd "${repo}"\ngit push origin main`,
    expected: false
  }
]) {
  it.effect(`uses corroborated Git changes with ${label}`, () =>
    Effect.gen(function* () {
      const git = yield* Git
      const repo = yield* seedRepository
      const bare = yield* tempFolder
      yield* git.run(bare, ["init", "--bare"])
      yield* git.run(repo, ["remote", "add", "origin", "git@github.com:team/repo.git"])
      const sent = yield* Deferred.make<void>()
      const writes: Write[] = []
      const coordinator = fakeCoordinator(undefined, {
        FindSessionWorkstream: () => Effect.succeed({ workstream }),
        WriteSessionPointer: (write) =>
          Effect.gen(function* () {
            writes.push(write)
            if (write.entry.toolCallId === "sentinel") yield* Deferred.succeed(sent, undefined)
            return written(write)
          })
      })
      const dataDir = yield* tempDataDir
      const snapshots = Snapshots.layerNoDeps.pipe(Layer.provide(testGit()))
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const project = yield* seedProject(repo)
        const session = yield* manager.create({
          projectId: project.id,
          checkout: "shared",
          agent: "claude"
        })
        const agent = yield* startTurn(session.id)
        const head = yield* commitFile(repo, "ours.txt")
        yield* git.run(repo, [
          "-c",
          `remote.origin.pushurl=${bare}`,
          "push",
          "-q",
          "origin",
          "HEAD:main"
        ])
        for (const [id, text, rawOutput] of [
          ["push", command(repo), ""],
          ["sentinel", "gh pr comment 12", `${target}#issuecomment-1`]
        ] as const) {
          agent.emit({
            type: "update",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: ToolCallId.make(id),
              name: "Bash",
              status: "completed",
              rawInput: { command: text },
              rawOutput
            }
          })
        }
        agent.emit(ended)
        yield* Deferred.await(sent)
        assert.deepStrictEqual(
          writes
            .filter(({ entry }) => entry.action === "pushed")
            .map(({ entry }) => entry.link.target),
          expected ? [`https://github.com/team/repo/commit/${head}`] : []
        )
      }).pipe(
        Effect.provide(
          PointersLive.pipe(
            Layer.provideMerge(
              managerAt(dataDir, Effect.void, coordinator, "claude", [], snapshots)
            ),
            Layer.provide(coordinator)
          )
        )
      )
    }).pipe(Effect.provide(testGit()))
  )
}
