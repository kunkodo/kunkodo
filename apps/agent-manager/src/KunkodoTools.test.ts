import { assert, describe, it } from "@effect/vitest"
import {
  type AgentKind,
  type Attachment,
  type Entry,
  EntryId,
  forgeItemRefOf,
  makeLink,
  ManagerId,
  maxListLength,
  maxTextLength,
  type Subscription,
  SubscriptionId,
  SubscriptionNotFound,
  type SessionWorkstreamStart,
  NotSessionWorkstream,
  SessionClosed,
  SessionId,
  SessionNotAttached,
  type Workstream,
  WorkstreamId,
  InvalidDecisionReference,
  readWorkflowDefinition,
  type Workflow,
  WorkflowId,
  WorkflowNameTaken,
  WorkflowRunId,
  WorkflowStepId,
  WorkflowNotFound,
  type WorkflowVersion,
  WorkflowVersionConflict,
  maxEvidenceCommits,
  maxEvidenceDiffLength,
  maxEvidenceFiles,
  maxEvidenceHunks,
  maxEvidenceTests,
  type OutlinedEntry,
  ProjectId,
  StoreError,
  ToolCallId
} from "@kunkodo/protocol"
import { Effect, Latch, Layer, Option, type Schema } from "effect"
import { McpProtocol, McpServer, McpTest } from "effect/ai"
import type { AgentDriver } from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { kunkodoCheckerTools, kunkodoToolNames } from "./AgentMcp.ts"
import { CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { type CheckedInterval, type CheckerRun, CheckerStore } from "./CheckerStore.ts"
import {
  KunkodoTools,
  KunkodoToolsLive,
  checkKey,
  KunkodoToolVisibility,
  McpCaller,
  whyNoWorkstream,
  writeKey
} from "./KunkodoTools.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { McpTokens } from "./McpTokens.ts"
import { offeredModes as claudeModes } from "./drivers/ClaudeDriver.ts"
import { offeredModes as codexModes } from "./drivers/CodexDriver.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"
import { exampleDefinition } from "./WorkflowTools.ts"
import { maxAnswerBytes } from "./ToolAnswers.ts"

const sessionId = SessionId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf35")
const own = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
const other = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3806")

const workstream: Workstream = {
  id: own,
  title: "MCP",
  brief: "",
  stage: "active",
  links: [],
  createdAt: 1,
  updatedAt: 1
}

let entries = 0
const entryOf = (body: Entry["body"], author: Entry["author"]): Entry => ({
  id: EntryId.make(`01a28d6d-51b4-7691-9683-${String(++entries).padStart(12, "0")}`),
  workstreamId: own,
  author,
  createdAt: entries,
  body
})
const agent = { type: "agent", name: "Codex" } as const
const person = { type: "person", name: "Engineer" } as const

const plainDecision = {
  type: "decision",
  choice: "Use MCP",
  optionsRejected: "",
  rationale: "Both agents speak it",
  authority: "own-call",
  needsReview: true,
  supersedes: [],
  links: []
} as const

/** What `get_workstream` answers with, as an agent reads it. */
interface WorkstreamAnswer {
  readonly workstream?: unknown
  readonly sessions?: ReadonlyArray<Attachment>
  readonly sessionCount?: number
  readonly entries?: ReadonlyArray<{
    readonly entry?: OutlinedEntry
    readonly decision?: unknown
    readonly cutId?: string
    readonly kind?: string
  }>
  readonly nextEntry?: string
  readonly item?: unknown
  readonly text?: {
    readonly from: number
    readonly part: string
    readonly length: number
    readonly next?: number
  }
}

/** What the fake Coordinator was asked to write. */
type Written = Parameters<NonNullable<ManagerHandlers["WriteSessionEntry"]>>[0]

// The tools ask a driver for its modes alone.
const driver = (named: AgentKind): Partial<AgentDriver> => ({
  modes: named === "claude" ? claudeModes : codexModes
})

/**
 * The tools as an agent reaches them, through Effect's MCP server, for a
 * session in the turn given, against a Coordinator faked by `handlers`.
 */
const client = (
  handlers: ManagerHandlers | undefined,
  {
    turn = 3,
    unvouchedEvent = false,
    kind = "codex",
    start = Option.none(),
    run,
    decisionWrites = [],
    withDecisionWrites = (_id, effect) => effect,
    checked = []
  }: {
    readonly turn?: number | (() => number)
    readonly unvouchedEvent?: boolean
    readonly kind?: AgentKind
    /** How the session's start went, as `McpTokens.startOf` gives it. */
    readonly start?: Option.Option<SessionWorkstreamStart | null>
    /** Makes the session a checker of this. */
    readonly run?: CheckerRun
    readonly decisionWrites?: Array<CheckedInterval>
    readonly withDecisionWrites?: typeof CheckerStore.Service.withDecisionWrites
    /** The checks that were recorded as written. */
    readonly checked?: Array<string>
  } = {}
) => {
  const Caller = McpServer.middleware<{ provides: McpCaller }>()((effect) =>
    Effect.provideService(
      effect,
      McpCaller,
      McpCaller.of({ sessionId, agent: kind, checker: run !== undefined })
    )
  )
  const checkerStore = Layer.succeed(
    CheckerStore,
    CheckerStore.of({
      settings: Effect.die("not used"),
      setSettings: () => Effect.die("not used"),
      savePushBaseline: () => Effect.die("not used"),
      pushBaseline: () => Effect.die("not used"),
      recordSnapshot: () => Effect.die("not used"),
      withDecisionWrites,
      recordWorkflowDecision: () => Effect.void,
      recordDecisionWrite: (interval) =>
        Effect.sync(() => {
          decisionWrites.push(interval)
        }),
      recordTurn: () => Effect.die("not used"),
      duePointers: Effect.die("not used"),
      pointersChanged: Latch.makeUnsafe(),
      bindPointers: () => Effect.die("not used"),
      advancePointers: () => Effect.die("not used"),
      clearPointers: () => Effect.die("not used"),
      nextPending: Effect.die("not used"),
      duePending: Effect.die("not used"),
      dueEvidence: Effect.die("not used"),
      nextEvidence: Effect.die("not used"),
      evidenceChanged: Latch.makeUnsafe(),
      saveEvidence: () => Effect.die("not used"),
      clearEvidence: () => Effect.die("not used"),
      pendingChanged: Latch.makeUnsafe(),
      touches: () => Effect.die("not used"),
      notices: () => Effect.die("not used"),
      markJudged: () => Effect.die("not used"),
      clearNotices: () => Effect.die("not used"),
      clearPending: () => Effect.die("not used"),
      snapshot: () => Effect.die("not used"),
      run: () => Effect.succeed(Option.fromNullishOr(run)),
      markAttached: () => Effect.die("not used"),
      markChecked: (_session, checkId) =>
        Effect.sync(() => {
          checked.push(checkId)
        }),
      openRuns: Effect.die("not used")
    })
  )
  const tokens = Layer.succeed(
    McpTokens,
    McpTokens.of({
      issue: () => Effect.die("not used"),
      callerOf: () => Effect.die("not used"),
      turnOf: () => Effect.sync(() => (typeof turn === "number" ? turn : turn())),
      decisionTurn: () =>
        Effect.sync(() => ({
          turn: typeof turn === "number" ? turn : turn(),
          unvouchedEvent
        })),
      startOf: () => Effect.succeed(start)
    })
  )
  const drivers = Layer.succeed(
    AgentDrivers,
    AgentDrivers.of({ get: (named) => Effect.succeed(driver(named) as AgentDriver) })
  )
  return McpTest.makeClient(
    McpServer.toolkit(KunkodoTools).pipe(
      Layer.provide(KunkodoToolVisibility.layer),
      Layer.provide(Caller.layer),
      Layer.provide(KunkodoToolsLive),
      Layer.provide([
        fakeCoordinator(undefined, handlers),
        tokens,
        checkerStore,
        drivers,
        IdGenerator.layer
      ])
    ),
    { protocols: [McpProtocol.v2025_06_18] }
  )
}

const textOf = (result: { readonly content: ReadonlyArray<unknown> }) =>
  result.content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""
    )
    .join("")

/** A Coordinator that keeps what it is asked to write, and answers with it. */
const recording = () => {
  const writes: Array<Written> = []
  const handlers: ManagerHandlers = {
    WriteSessionEntry: (payload) =>
      Effect.sync(() => {
        writes.push(payload)
        const { body, ...rest } = entryOf(payload.entry, agent)
        return {
          entry: { ...rest, body, session: payload.session, author: agent },
          cursor: writes.length
        }
      })
  }
  return { writes, handlers }
}

/** Calls `get_workstream` on the session's own, for an answer that an agent is shown whole. */
const readWorkstream = Effect.fnUntraced(function* (
  mcp: Effect.Success<ReturnType<typeof client>>,
  arguments_: object
) {
  const result = yield* mcp.callTool({
    name: "get_workstream",
    arguments: { workstreamId: own, ...arguments_ }
  })
  assert.isFalse(result.isError, textOf(result))
  assert.isAtMost(Buffer.byteLength(textOf(result)), maxAnswerBytes)
  assert.isAtMost(Buffer.byteLength(JSON.stringify(result.structuredContent)), maxAnswerBytes)
  return result.structuredContent as WorkstreamAnswer
})

describe("Kunkodo's MCP tools", () => {
  it.effect("are the tools the agents are told of, each annotated", () =>
    Effect.gen(function* () {
      const mcp = yield* client(undefined)
      const { tools } = yield* mcp.listTools()
      assert.deepStrictEqual(
        tools.map(({ name }) => name),
        kunkodoToolNames.filter((name) => name !== "write_check")
      )
      for (const { name, description, annotations } of tools) {
        // Claude Code cuts a longer one off.
        assert.isAtMost(description?.length ?? 0, 4096, name)
        const reads = name.startsWith("get_") || name.startsWith("list_")
        assert.deepStrictEqual(
          annotations && {
            readOnlyHint: annotations.readOnlyHint,
            destructiveHint: annotations.destructiveHint,
            idempotentHint: annotations.idempotentHint,
            openWorldHint: annotations.openWorldHint
          },
          {
            readOnlyHint: reads,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
          },
          name
        )
      }
    })
  )

  it.effect(
    "uses the caller's session for forge subscriptions and reports an unknown id in words",
    () =>
      Effect.gen(function* () {
        const url = "https://github.com/example/project/issues/1"
        const item = forgeItemRefOf(url)
        assert(item !== undefined)
        const target = { type: "forge_item", workstreamId: own, url } as const
        const subscription: Subscription = {
          id: SubscriptionId.make("01a28d6d-51b4-7691-9683-000000000023"),
          target: { type: "forge_item", workstreamId: own, item },
          subscriber: { type: "session", sessionId },
          createdBy: agent,
          createdAt: 1
        }
        const mcp = yield* client({
          Subscribe: (payload) =>
            Effect.sync(() => {
              assert.deepStrictEqual(payload, {
                sessionId,
                target,
                agent: "Codex",
                idempotencyKey: "agent:follow-one"
              })
              return { subscription, cursor: 1 }
            }),
          ListSubscriptions: (payload) =>
            Effect.sync(() => {
              assert.deepStrictEqual(payload, { sessionId })
              return { subscriptions: [subscription] }
            }),
          Unsubscribe: (payload) =>
            Effect.gen(function* () {
              assert.strictEqual(payload.sessionId, sessionId)
              if (payload.subscriptionId !== subscription.id)
                return yield* new SubscriptionNotFound({ subscriptionId: payload.subscriptionId })
              return {
                subscription: { ...subscription, ended: { at: 2, reason: "removed" } },
                cursor: 2
              }
            })
        })
        const followed = yield* mcp.callTool({
          name: "subscribe",
          arguments: { target, idempotencyKey: "follow-one" }
        })
        assert.isFalse(followed.isError)
        assert.include(textOf(followed), subscription.id)
        const listed = yield* mcp.callTool({ name: "list_subscriptions", arguments: {} })
        assert.include(textOf(listed), subscription.id)
        const stopped = yield* mcp.callTool({
          name: "unsubscribe",
          arguments: { subscriptionId: subscription.id }
        })
        assert.isFalse(stopped.isError)
        assert.include(textOf(stopped), "removed")
        const absent = yield* mcp.callTool({
          name: "unsubscribe",
          arguments: { subscriptionId: "01a28d6d-51b4-7691-9683-000000000024" }
        })
        assert.isTrue(absent.isError)
        assert.include(textOf(absent), "This session has no subscription with that id")
      })
  )

  it.effect("explains a refused subscribe and rejects a malformed forge URL before the RPC", () =>
    Effect.gen(function* () {
      const valid = {
        target: {
          type: "forge_item",
          workstreamId: other,
          url: "https://github.com/team/app/issues/1"
        },
        idempotencyKey: "follow"
      }
      for (const [error, expected] of [
        [
          new NotSessionWorkstream({ sessionId, workstreamId: other, current: own }),
          `in the workstream ${own}, not ${other}`
        ],
        [
          new SessionNotAttached({ sessionId }),
          "This session is in no workstream and cannot follow an item"
        ],
        [new SessionClosed({ sessionId }), "This session is closed and cannot follow an item"]
      ] as const) {
        const mcp = yield* client({ Subscribe: () => Effect.fail(error) })
        const refused = yield* mcp.callTool({ name: "subscribe", arguments: valid })
        assert.isTrue(refused.isError)
        assert.include(textOf(refused), expected)
      }
      const mcp = yield* client({
        Subscribe: () => Effect.die("Malformed URL reached the Coordinator")
      })
      const malformed = yield* mcp
        .callTool({
          name: "subscribe",
          arguments: { ...valid, target: { ...valid.target, url: "https://github.com/team/app" } }
        })
        .pipe(Effect.flip)
      assert.include(
        malformed.message,
        "Expected the address of a pull request, issue or commit at GitHub or a Gitea"
      )
    })
  )

  it.effect("stamps only decision writes after an unvouched event", () =>
    Effect.gen(function* () {
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers, { unvouchedEvent: true })
      yield* mcp.callTool({
        name: "write_decision",
        arguments: {
          workstreamId: own,
          choice: "Keep it",
          rationale: "It works.",
          optionsRejected: "",
          authority: "own-call",
          needsReview: false
        }
      })
      yield* mcp.callTool({ name: "write_note", arguments: { workstreamId: own, text: "A note." } })
      assert.deepStrictEqual(
        writes.map(({ session }) => session),
        [
          { id: sessionId, turn: 3, unvouchedEvent: true },
          { id: sessionId, turn: 3 }
        ]
      )
    })
  )

  it.effect("reads a workstream with each decision's status, derived from the log", () =>
    Effect.gen(function* () {
      const declared = entryOf(
        {
          type: "decision",
          choice: "Use MCP",
          optionsRejected: "",
          rationale: "Both agents speak it",
          authority: "own-call",
          needsReview: true,
          supersedes: [],
          links: []
        },
        agent
      )
      const review = entryOf(
        { type: "review", verdict: "dispute", targets: [declared.id], text: "No" },
        person
      )
      const note = entryOf({ type: "note", text: "A note" }, agent)
      const report = entryOf({ type: "report", text: "Done." }, agent)
      const check = entryOf(
        {
          type: "check",
          checkedTurn: { id: sessionId, turn: 2 },
          results: [{ decisionId: declared.id, result: "unsupported", reason: "No MCP call." }],
          undeclared: ""
        },
        agent
      )
      const asked: Array<string> = []
      const mcp = yield* client({
        GetWorkstream: (payload) =>
          Effect.sync(() => {
            asked.push(`get ${payload.sessionId} ${payload.workstreamId}`)
            return { workstream, sessions: [] }
          }),
        ListEntries: () => Effect.succeed({ entries: [declared, review, note, report, check] })
      })
      const result = yield* mcp.callTool({
        name: "get_workstream",
        arguments: { workstreamId: own }
      })
      assert.isFalse(result.isError)
      const read = result.structuredContent as {
        readonly entries: ReadonlyArray<{ readonly entry: Entry; readonly decision?: unknown }>
      }
      assert.deepStrictEqual(asked, [`get ${sessionId} ${own}`])
      assert.deepStrictEqual(read.entries[0]?.decision, {
        status: "disputed",
        supersededBy: [],
        reviewedBy: [review.id],
        needsReview: true,
        reviewReasons: [{ type: "check", checkId: check.id }]
      })
      assert.isUndefined(read.entries[2]?.decision)
    })
  )

  /** Reads the workstream page by page, each answer within what an agent is shown. */
  const pagesOf = Effect.fnUntraced(function* (mcp: Effect.Success<ReturnType<typeof client>>) {
    const pages: Array<WorkstreamAnswer> = []
    let fromEntry: string | undefined
    do {
      const page = yield* readWorkstream(mcp, fromEntry === undefined ? {} : { fromEntry })
      pages.push(page)
      fromEntry = page.nextEntry
    } while (fromEntry !== undefined)
    return pages
  })

  /** Reads one entry, or the workstream, in full, from all of its parts. */
  const itemOf = Effect.fnUntraced(function* (
    mcp: Effect.Success<ReturnType<typeof client>>,
    item: string
  ) {
    const first = yield* readWorkstream(mcp, { item })
    if (first.text === undefined) return first.item
    let json = first.text.part
    for (let next = first.text.next; next !== undefined;) {
      const { text } = yield* readWorkstream(mcp, { item, from: next })
      assert.strictEqual(text?.from, next)
      json += text!.part
      next = text!.next
    }
    assert.strictEqual(json.length, first.text.length)
    return JSON.parse(json) as unknown
  })

  // workflows 0024
  it.effect("pages a long workstream, each decision with its status from the whole log", () =>
    Effect.gen(function* () {
      const declared = entryOf(plainDecision, agent)
      const run = (index: number) =>
        entryOf(
          {
            type: "workflow_pointer",
            workflow: { id: WorkflowId.make(own), name: "Sample", version: 1 },
            run: {
              managerId: ManagerId.make("0f".repeat(16)),
              runId: WorkflowRunId.make(`run-${index}`),
              stepId: WorkflowStepId.make("reply"),
              iteration: 0
            },
            link: {
              kind: "pull-request",
              target: "https://github.com/a/b/pull/2",
              forge: { provider: "github", repo: "a/b", number: 2 }
            },
            action: { type: "commented" }
          },
          { type: "workflow", name: "Sample" }
        )
      const pointers = Array.from({ length: 1000 }, (_, index) => run(index))
      const review = entryOf(
        { type: "review", verdict: "dispute", targets: [declared.id], text: "No" },
        person
      )
      const log = [declared, ...pointers, review]
      const mcp = yield* client({
        GetWorkstream: () => Effect.succeed({ workstream, sessions: [] }),
        ListEntries: () => Effect.succeed({ entries: log })
      })
      const pages = yield* pagesOf(mcp)
      assert.deepStrictEqual(pages[0]?.workstream, workstream)
      assert.strictEqual(pages[0]?.sessionCount, 0)
      assert.isTrue(pages.slice(1).every((page) => !("workstream" in page || "sessions" in page)))
      assert.deepStrictEqual(
        pages.flatMap((page) => page.entries!.map(({ entry }) => entry?.id)),
        log.map(({ id }) => id)
      )
      assert.deepNestedInclude(pages[0], { "entries[0].decision.status": "disputed" })
      const missing = yield* mcp.callTool({
        name: "get_workstream",
        arguments: { workstreamId: own, fromEntry: other }
      })
      assert.isTrue(missing.isError)
      assert.include(textOf(missing), `has no entry ${other}`)
    })
  )

  it.effect("cuts an entry too long for an answer, and gives all of it in parts", () =>
    Effect.gen(function* () {
      const long = entryOf({ ...plainDecision, rationale: '\u4e2d\n"'.repeat(30_000) }, agent)
      const reviews = Array.from({ length: 400 }, () =>
        entryOf({ type: "review", verdict: "approve", targets: [long.id], text: "" }, person)
      )
      const large = {
        ...workstream,
        brief: "b".repeat(maxTextLength),
        links: Array.from({ length: maxListLength }, (_, index) =>
          makeLink({ target: `https://example.com/${index}/${"x".repeat(1000)}` })
        )
      }
      const mcp = yield* client({
        GetWorkstream: () =>
          Effect.succeed({
            workstream: large,
            sessions: Array.from({ length: 500 }, (_, index) => ({
              sessionId,
              workstreamId: own,
              attachedAt: index
            }))
          }),
        ListEntries: () => Effect.succeed({ entries: [long, ...reviews] })
      })
      const [page] = yield* pagesOf(mcp)
      assert.strictEqual(page?.sessionCount, 500)
      assert.strictEqual(page?.sessions?.at(-1)?.attachedAt, 499)
      assert.deepNestedInclude(page, {
        "workstream.cutId": own,
        "workstream.outline.title": workstream.title,
        "workstream.outline.brief": { cut: "b".repeat(200), length: maxTextLength },
        "entries[0].cutId": long.id,
        "entries[0].kind": "decision",
        "entries[0].status": "approved",
        "entries[0].outline.body.choice": plainDecision.choice
      })
      assert.deepStrictEqual(yield* itemOf(mcp, own), large)
      const whole = yield* itemOf(mcp, long.id)
      assert.deepNestedInclude(whole as object, {
        entry: long,
        "decision.reviewedBy": reviews.map(({ id }) => id)
      })
      const short = yield* itemOf(mcp, reviews[0]!.id)
      assert.deepStrictEqual(short, { entry: reviews[0] })

      // One that has room only on a page without the workstream waits for it.
      const note = entryOf({ type: "note", text: "n".repeat(9000) }, agent)
      const second = yield* client({
        GetWorkstream: () =>
          Effect.succeed({ workstream: { ...workstream, brief: "b".repeat(3000) }, sessions: [] }),
        ListEntries: () => Effect.succeed({ entries: [note, reviews[0]!] })
      })
      assert.deepStrictEqual<unknown>(
        (yield* pagesOf(second)).map((each) => each.entries),
        [[], [{ entry: note }, { entry: reviews[0] }]]
      )
    })
  )

  // workflows 0024: a patch of 200,000 characters is the checker's, not the agent's.
  it.effect("reads evidence without its patch and hunks, so a full-size entry stays small", () =>
    Effect.gen(function* () {
      const declared = entryOf(
        {
          type: "decision",
          choice: "Use MCP",
          optionsRejected: "",
          rationale: "Both agents speak it",
          authority: "own-call",
          needsReview: true,
          supersedes: [],
          links: []
        },
        agent
      )
      const hunk = { oldStart: 10, oldLines: 2, newStart: 10, newLines: 4 }
      // Every bound the outline drops at its largest, the lists at theirs.
      const commits = Array.from({ length: maxEvidenceCommits }, (_, index) => ({
        sha: index.toString(16).padStart(40, "0"),
        subject: `Change part ${index} of the store`
      }))
      const evidence = entryOf(
        {
          type: "evidence",
          turn: { id: sessionId, turn: 2 },
          decisions: [declared.id],
          lateDecisions: [],
          project: ProjectId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf99"),
          commits,
          files: Array.from({ length: maxEvidenceFiles }, (_, index) => ({
            path: `src/module-${index}/Store.ts`,
            status: "modified",
            added: 12,
            removed: 3,
            hunks: Array.from({ length: maxEvidenceHunks / maxEvidenceFiles }, () => hunk)
          })),
          diff: "x".repeat(maxEvidenceDiffLength),
          cut: true,
          tests: Array.from({ length: maxEvidenceTests }, (_, index) => ({
            command: "pnpm test",
            result: "passed",
            toolCallId: ToolCallId.make(`call_${index}`)
          })),
          span: { fromCursor: 10, toCursor: 42 }
        },
        agent
      )
      const mcp = yield* client({
        GetWorkstream: () => Effect.succeed({ workstream, sessions: [] }),
        ListEntries: () => Effect.succeed({ entries: [declared, evidence] })
      })
      const [page] = yield* pagesOf(mcp)
      const cut = page?.entries?.[1]
      assert.strictEqual(cut?.kind, "evidence")
      assert.deepNestedInclude(cut, {
        "outline.body.commits[0]": commits[0],
        "outline.body.commits[10]": { more: maxEvidenceCommits - 10 },
        "outline.body.cut": true
      })
      const { entry } = (yield* itemOf(mcp, evidence.id)) as { readonly entry: OutlinedEntry }
      const outlined = entry.body
      assert(outlined.type === "evidence")
      assert.notProperty(outlined, "diff")
      assert.isTrue(outlined.files.every((file) => !("hunks" in file)))
      assert.deepStrictEqual(outlined.files[0], {
        path: "src/module-0/Store.ts",
        status: "modified",
        added: 12,
        removed: 3
      })
      assert.lengthOf(outlined.commits, maxEvidenceCommits)
      assert.lengthOf(outlined.tests, maxEvidenceTests)
      assert.isTrue(outlined.cut)
      assert.deepStrictEqual(outlined.span, { fromCursor: 10, toCursor: 42 })
      // The patch alone was 200,000 characters.
      assert.isBelow(JSON.stringify(entry).length, 60_000)
    })
  )

  it.effect("reads the session's workstream without requesting sessions or entries", () =>
    Effect.gen(function* () {
      const none = yield* client({
        FindSessionWorkstream: () => Effect.succeed({ workstream: null })
      })
      const empty = yield* none.callTool({ name: "get_session_workstream", arguments: {} })
      // From a Coordinator before 0.4.0, which cannot say whether it was detached.
      assert.deepStrictEqual(empty.structuredContent, {
        workstream: null,
        noWorkstream: "unknown"
      })

      const attached = yield* client({
        FindSessionWorkstream: () => Effect.succeed({ workstream })
      })
      const found = yield* attached.callTool({ name: "get_session_workstream", arguments: {} })
      assert.deepStrictEqual(found.structuredContent, { workstream })
      assert.deepStrictEqual(found.content, [
        { type: "text", text: JSON.stringify({ workstream }) }
      ])
    })
  )

  it.effect("says why the session is in no workstream", () =>
    Effect.gen(function* () {
      const why = Effect.fnUntraced(function* (
        start: Option.Option<SessionWorkstreamStart | null>,
        detachedAt: number | null
      ) {
        const mcp = yield* client(
          { FindSessionWorkstream: () => Effect.succeed({ workstream: null, detachedAt }) },
          { start }
        )
        const { structuredContent } = yield* mcp.callTool({
          name: "get_session_workstream",
          arguments: {}
        })
        return structuredContent
      })
      assert.deepStrictEqual(yield* why(Option.some(null), null), {
        workstream: null,
        noWorkstream: "none-chosen"
      })
      // A detach since wins over what the start asked for.
      assert.deepStrictEqual(
        yield* why(Option.some({ type: "attached", workstreamId: own, cursor: 1 }), 5),
        { workstream: null, noWorkstream: "detached" }
      )
      const attached = yield* client(
        { FindSessionWorkstream: () => Effect.succeed({ workstream, detachedAt: 5 }) },
        { start: Option.some(null) }
      )
      const found = yield* attached.callTool({ name: "get_session_workstream", arguments: {} })
      assert.deepStrictEqual(found.structuredContent, { workstream })
    })
  )

  it("tells a deliberate start from a failed one, a detach, and what is not known", () => {
    const failed = Option.some({ type: "failed", reason: "listener" } as const)
    const unconfirmed = Option.some({ type: "failed", reason: "unconfirmed" } as const)
    const attached = Option.some({ type: "attached", workstreamId: own, cursor: 1 } as const)
    assert.strictEqual(whyNoWorkstream(Option.some(null), null), "none-chosen")
    assert.strictEqual(whyNoWorkstream(failed, null), "start-failed")
    assert.strictEqual(whyNoWorkstream(unconfirmed, null), "start-failed")
    assert.strictEqual(whyNoWorkstream(Option.some(null), 7), "detached")
    assert.strictEqual(whyNoWorkstream(failed, 7), "detached")
    // Attached at the start, in none now, with no detach: the record disagrees.
    assert.strictEqual(whyNoWorkstream(attached, null), "unknown")
    // Created without a first prompt: its start was not kept.
    assert.strictEqual(whyNoWorkstream(Option.none(), null), "unknown")
    // A Coordinator before 0.4.0 does not say whether it was detached.
    assert.strictEqual(whyNoWorkstream(Option.some(null), undefined), "unknown")
  })

  it.effect("writes as the session, in its turn, and an identical call once, in any turn", () =>
    Effect.gen(function* () {
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers, { turn: 4 })
      const note = { workstreamId: own, text: "Found it" }
      const first = yield* mcp.callTool({ name: "write_note", arguments: note })
      assert.isFalse(first.isError)
      const later = yield* client(handlers, { turn: 5 })
      yield* later.callTool({ name: "write_note", arguments: note })
      yield* mcp.callTool({ name: "write_report", arguments: note })
      yield* mcp.callTool({
        name: "write_note",
        arguments: { ...note, idempotencyKey: "mine" }
      })
      assert.deepStrictEqual(
        writes.map(({ session, agent: name, workstreamId, entry }) => ({
          session,
          name,
          workstreamId,
          entry
        }))[0],
        {
          session: { id: sessionId, turn: 4 },
          name: "Codex",
          workstreamId: own,
          entry: { type: "note", text: "Found it" }
        }
      )
      const keys = writes.map(({ idempotencyKey }) => idempotencyKey)
      // The same call in another turn has the same key, which the
      // Coordinator writes once.
      assert.strictEqual(keys[0], keys[1])
      assert.strictEqual(keys[0], writeKey("write_note", note))
      assert.notStrictEqual(keys[2], keys[0])
      assert.strictEqual(keys[3], "agent:mine")
    })
  )

  it("makes one key of the tool and its words, whatever the order of fields", () => {
    const one = writeKey("write_note", { workstreamId: own, text: "same" })
    assert.strictEqual(one, writeKey("write_note", { text: "same", workstreamId: own }))
    assert.notStrictEqual(one, writeKey("write_report", { workstreamId: own, text: "same" }))
    assert.notStrictEqual(one, writeKey("write_note", { workstreamId: own, text: "other" }))
  })

  it.effect("fills in decision defaults and treats empty source trust as absent", () =>
    Effect.gen(function* () {
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers, { kind: "claude" })
      const result = yield* mcp.callTool({
        name: "write_decision",
        arguments: {
          workstreamId: own,
          choice: "Tokens in a header",
          optionsRejected: "In the path: Codex prints it.",
          rationale: "0016",
          authority: "own-call",
          sourceTrust: "",
          needsReview: true
        }
      })
      assert.isFalse(result.isError)
      assert.strictEqual(writes[0]?.agent, "Claude")
      assert.deepStrictEqual(writes[0]?.entry, {
        type: "decision",
        choice: "Tokens in a header",
        optionsRejected: "In the path: Codex prints it.",
        rationale: "0016",
        authority: "own-call",
        needsReview: true,
        supersedes: [],
        links: []
      })
    })
  )

  it.effect("takes links with a kind or leaves it to recognition", () =>
    Effect.gen(function* () {
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers)
      const result = yield* mcp.callTool({
        name: "write_decision",
        arguments: {
          workstreamId: own,
          choice: "Link the work",
          optionsRejected: "",
          rationale: "0026",
          authority: "own-call",
          needsReview: false,
          links: [
            { target: "https://github.com/kunkodo/kunkodo/pull/5", label: "the PR" },
            { target: "https://gitea.test/team/app/commit/abcdef1" },
            { target: "docs/ideas/kunkodo.md" },
            { target: "https://example.test/notes" },
            { target: own, kind: "workstream" },
            { target: "https://github.com/a/b/issues/9", kind: "url" }
          ]
        }
      })
      assert.isFalse(result.isError)
      const written = writes[0]?.entry
      assert.deepStrictEqual(written?.type === "decision" ? written.links : undefined, [
        {
          kind: "pull-request",
          target: "https://github.com/kunkodo/kunkodo/pull/5",
          label: "the PR",
          forge: { provider: "github", repo: "kunkodo/kunkodo", number: 5 }
        },
        {
          kind: "commit",
          target: "https://gitea.test/team/app/commit/abcdef1",
          forge: { provider: "gitea", repo: "team/app", sha: "abcdef1" }
        },
        { kind: "path", target: "docs/ideas/kunkodo.md" },
        { kind: "url", target: "https://example.test/notes" },
        { kind: "workstream", target: own },
        { kind: "url", target: "https://github.com/a/b/issues/9" }
      ])
      // A target that does not fit the kind given is refused, in words.
      const wrong = yield* mcp.callTool({
        name: "create_workstream",
        arguments: { title: "x", links: [{ target: "not-an-id", kind: "entry" }] }
      })
      assert.isTrue(wrong.isError)
      assert.include(textOf(wrong), "The target of a link of kind entry is the entry's id")
    })
  )

  it.effect("refuses, in words, what the protocol would refuse, and writes nothing", () =>
    Effect.gen(function* () {
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers)
      const decision = {
        workstreamId: own,
        choice: "Keep it",
        optionsRejected: "",
        rationale: "It works",
        authority: "own-call",
        needsReview: true
      }
      const someId = "01a28d6d-51b4-7691-9683-000000000001"
      for (const [arguments_, said] of [
        [
          { ...decision, sourceTrust: "A blog" },
          /Only an externally informed decision has a source trust/
        ],
        [
          { ...decision, authority: "externally-informed" },
          /Say how far the source is trusted.*Unverified/
        ],
        [{ ...decision, supersedes: [someId, someId] }, /Expected distinct ids/]
      ] as const) {
        const result = yield* mcp.callTool({ name: "write_decision", arguments: arguments_ })
        assert.isTrue(result.isError)
        assert.include(textOf(result), "Nothing was written")
        assert.match(textOf(result), said)
        assert.notInclude(textOf(result), "internal server error")
      }
      // What the parameters' own schema refuses is an MCP error, in the
      // schema's words, never an internal one.
      const nul = yield* Effect.flip(
        mcp.callTool({ name: "write_decision", arguments: { ...decision, choice: "a\u0000b" } })
      )
      assert.include(nul.message, "no NUL")
      assert.deepStrictEqual(writes, [])
    })
  )

  it.effect("tells the agent, in words, why a write was refused", () =>
    Effect.gen(function* () {
      const elsewhere = yield* client({
        WriteSessionEntry: () =>
          Effect.fail(new NotSessionWorkstream({ sessionId, workstreamId: other, current: own }))
      })
      const moved = yield* elsewhere.callTool({
        name: "write_note",
        arguments: { workstreamId: other, text: "Elsewhere" }
      })
      assert.isTrue(moved.isError)
      assert.include(textOf(moved), `in the workstream ${own}, not ${other}`)

      const loose = yield* client({
        WriteSessionEntry: () => Effect.fail(new SessionNotAttached({ sessionId }))
      })
      const none = yield* loose.callTool({
        name: "write_note",
        arguments: { workstreamId: own, text: "Anywhere" }
      })
      assert.include(textOf(none), "only if they ask for a workstream")
    })
  )

  it.effect("tells the agent that the Coordinator is down, and writes nothing", () =>
    Effect.gen(function* () {
      const mcp = yield* client(undefined)
      const result = yield* mcp.callTool({
        name: "write_note",
        arguments: { workstreamId: own, text: "Lost" }
      })
      assert.isTrue(result.isError)
      assert.include(
        textOf(result),
        "The Workstream Coordinator is unavailable: it is not running, so nothing was written."
      )
      const read = yield* mcp.callTool({ name: "list_workstreams", arguments: {} })
      assert.isTrue(read.isError)
      assert.include(textOf(read), "The Workstream Coordinator is unavailable")
      assert.include(textOf(read), "so nothing was read")
    })
  )

  it.effect("writes nothing before the session's first turn", () =>
    Effect.gen(function* () {
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers, { turn: 0 })
      const result = yield* mcp.callTool({
        name: "write_note",
        arguments: { workstreamId: own, text: "Early" }
      })
      assert.isTrue(result.isError)
      assert.deepStrictEqual(writes, [])
    })
  )

  it.effect("creates a workstream for the session, once for a repeated call", () =>
    Effect.gen(function* () {
      const keys: Array<string> = []
      const mcp = yield* client({
        CreateSessionWorkstream: (payload) =>
          Effect.sync(() => {
            keys.push(`${payload.sessionId} ${payload.idempotencyKey}`)
            return {
              workstream: { ...workstream, title: payload.title },
              attachment: { sessionId, workstreamId: own, attachedAt: 1 },
              cursor: 1
            }
          })
      })
      const asked = { title: "Found work" }
      const result = yield* mcp.callTool({ name: "create_workstream", arguments: asked })
      yield* mcp.callTool({ name: "create_workstream", arguments: asked })
      assert.deepStrictEqual(result.structuredContent, {
        workstream: { ...workstream, title: "Found work" }
      })
      assert.strictEqual(keys[0], `${sessionId} ${writeKey("create_workstream", asked)}`)
      assert.strictEqual(keys[0], keys[1])
    })
  )

  it.effect("records only decision writes as candidates for a check", () =>
    Effect.gen(function* () {
      const decisionWrites: Array<CheckedInterval> = []
      const { handlers } = recording()
      const mcp = yield* client(handlers, { decisionWrites })
      yield* mcp.callTool({ name: "write_note", arguments: { workstreamId: own, text: "A note" } })
      const report = yield* mcp.callTool({
        name: "write_report",
        arguments: { workstreamId: own, text: "Done." }
      })
      assert.isFalse(report.isError)
      assert.deepStrictEqual(decisionWrites, [])
      const decision = yield* mcp.callTool({
        name: "write_decision",
        arguments: {
          workstreamId: own,
          choice: "Choose",
          optionsRejected: "",
          rationale: "Because",
          authority: "externally-informed",
          sourceTrust: "Unverified",
          needsReview: true
        }
      })
      assert.isFalse(decision.isError)
      assert.deepStrictEqual(decisionWrites, [{ sessionId, turn: 3, workstreamId: own }])
    })
  )

  it.effect("reads the decision's turn after acquiring the capture lock", () =>
    Effect.gen(function* () {
      let turn = 1
      const decisionWrites: Array<CheckedInterval> = []
      const { writes, handlers } = recording()
      const mcp = yield* client(handlers, {
        decisionWrites,
        turn: () => turn,
        withDecisionWrites: (_id, write) =>
          Effect.sync(() => {
            turn = 2
          }).pipe(Effect.andThen(write))
      })
      const result = yield* mcp.callTool({
        name: "write_decision",
        arguments: {
          workstreamId: own,
          choice: "Choose",
          optionsRejected: "",
          rationale: "Because",
          authority: "own-call",
          needsReview: true
        }
      })
      assert.isFalse(result.isError)
      assert.deepStrictEqual(writes[0]?.session, { id: sessionId, turn: 2 })
      assert.deepStrictEqual(decisionWrites, [{ sessionId, turn: 2, workstreamId: own }])
    })
  )

  const checkId = EntryId.make("01a28d6d-51b4-7691-9683-0000000000aa")
  const first = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b1")
  const second = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b2")
  const decisionIds = [first, second]
  const run: CheckerRun = {
    turn: 6,
    reportingSessionId: SessionId.make("01a28d6d-51b4-7691-9683-0000000000cc"),
    workstreamId: own,
    decisionIds,
    staleIds: [],
    attached: true,
    checkId: null
  }
  const results = [
    { decisionId: first, result: "corroborated", reason: "The diff shows it." },
    { decisionId: second, result: "unsupported", reason: "Nothing shows it." }
  ] as const

  it.effect("gives a checker the reads and write_check, and no other session write_check", () =>
    Effect.gen(function* () {
      const checker = yield* client(undefined, { run })
      const { tools } = yield* checker.listTools()
      assert.deepStrictEqual(
        tools.map(({ name }) => name),
        [...kunkodoCheckerTools]
      )
      const write = yield* checker
        .callTool({ name: "write_note", arguments: { workstreamId: own, text: "No" } })
        .pipe(Effect.flip)
      assert.match(write.message, /not found/i)

      for (const name of [
        "subscribe",
        "unsubscribe",
        "list_subscriptions",
        "write_workflow",
        "get_workflow",
        "list_workflows"
      ]) {
        const hidden = yield* checker.callTool({ name, arguments: {} }).pipe(Effect.flip)
        assert.match(hidden.message, /not found/i)
      }

      const ordinary = yield* client(undefined)
      const check = yield* ordinary
        .callTool({
          name: "write_check",
          arguments: { results, undeclared: "" }
        })
        .pipe(Effect.flip)
      assert.match(check.message, /not found/i)
    })
  )

  it.effect("writes a check of the saved turn, as the checker session", () =>
    Effect.gen(function* () {
      const writes: Array<Parameters<NonNullable<ManagerHandlers["WriteSessionCheck"]>>[0]> = []
      const checked: Array<string> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.sync(() => {
              writes.push(payload)
              const { body: _, ...rest } = entryOf(payload.entry, agent)
              return {
                entry: { ...rest, body: payload.entry, session: payload.session },
                cursor: 1
              }
            })
        },
        { run, checked, turn: 1, kind: "claude" }
      )
      const asked = { results, undeclared: "A new dependency." }
      const result = yield* mcp.callTool({ name: "write_check", arguments: asked })
      assert.isFalse(result.isError)
      assert.deepStrictEqual(writes, [
        {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          workstreamId: own,
          entry: {
            type: "check",
            checkedTurn: { id: run.reportingSessionId, turn: 6 },
            results,
            undeclared: "A new dependency."
          },
          idempotencyKey: checkKey(6)
        }
      ])
      assert.strictEqual(checked.length, 1)
    })
  )

  it.effect("refuses a check of decisions outside its interval", () =>
    Effect.gen(function* () {
      const writes: Array<unknown> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.sync(() => {
              writes.push(payload)
              return Effect.die("not written")
            }).pipe(Effect.flatten)
        },
        { run }
      )
      const refused = (arguments_: object, said: string) =>
        Effect.gen(function* () {
          const result = yield* mcp.callTool({ name: "write_check", arguments: arguments_ })
          assert.isTrue(result.isError)
          assert.include(textOf(result), said)
        })
      const elsewhere = EntryId.make("01a28d6d-51b4-7691-9683-0000000000ab")
      yield* refused(
        {
          results: [...results, { decisionId: elsewhere, result: "unsupported", reason: "?" }],
          undeclared: ""
        },
        `you were not given ${elsewhere}`
      )
      yield* refused(
        { results: results.slice(0, 1), undeclared: "" },
        `there is no result for ${second}`
      )
      yield* refused(
        { results: [results[0], results[0], results[1]], undeclared: "" },
        "Expected distinct decision ids"
      )
      assert.deepStrictEqual(writes, [])
    })
  )

  const approved = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b3")
  const staleRun: CheckerRun = { ...run, decisionIds: [], staleIds: [approved] }
  const verdicts = [
    { decisionId: approved, verdict: "upended", reason: "SQLite is gone." }
  ] as const

  it.effect("writes a check with a stale verdict on each approved decision it was given", () =>
    Effect.gen(function* () {
      const writes: Array<Parameters<NonNullable<ManagerHandlers["WriteSessionCheck"]>>[0]> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.sync(() => {
              writes.push(payload)
              const { body: _, ...rest } = entryOf(payload.entry, agent)
              return {
                entry: { ...rest, body: payload.entry, session: payload.session },
                cursor: 1
              }
            })
        },
        { run: staleRun, turn: 1, kind: "codex" }
      )
      // A turn that wrote no decision: no results, only verdicts.
      const result = yield* mcp.callTool({
        name: "write_check",
        arguments: { results: [], stale: verdicts, undeclared: "" }
      })
      assert.isFalse(result.isError)
      assert.deepStrictEqual(
        writes.map(({ entry }) => entry),
        [
          {
            type: "check",
            checkedTurn: { id: run.reportingSessionId, turn: 6 },
            results: [],
            stale: verdicts,
            undeclared: ""
          }
        ]
      )
    })
  )

  it.effect(
    "leaves out a verdict the Coordinator refuses as no longer approved, and keeps the rest",
    () =>
      Effect.gen(function* () {
        const reviewed = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b4")
        const sent: Array<Parameters<NonNullable<ManagerHandlers["WriteSessionCheck"]>>[0]> = []
        const checked: Array<string> = []
        const mcp = yield* client(
          {
            WriteSessionCheck: (payload) =>
              Effect.suspend(() => {
                sent.push(payload)
                const refused = payload.entry.stale?.find(
                  ({ decisionId }) => decisionId === reviewed
                )
                if (refused !== undefined)
                  return Effect.fail(
                    new InvalidDecisionReference({ entryId: reviewed, problem: "not_approved" })
                  )
                const { body: _, ...rest } = entryOf(payload.entry, agent)
                return Effect.succeed({
                  entry: { ...rest, body: payload.entry, session: payload.session },
                  cursor: 1
                })
              })
          },
          { run: { ...staleRun, decisionIds, staleIds: [approved, reviewed] }, checked }
        )
        const both = [
          ...verdicts,
          { decisionId: reviewed, verdict: "holds", reason: "Still holds." }
        ] as const
        const result = yield* mcp.callTool({
          name: "write_check",
          arguments: { results, stale: both, undeclared: "" }
        })
        assert.isFalse(result.isError)
        assert.deepStrictEqual(
          sent.map(({ entry }) => entry.stale),
          [both, verdicts]
        )
        // The same key, and the turn's own results kept.
        assert.deepStrictEqual(new Set(sent.map(({ idempotencyKey }) => idempotencyKey)).size, 1)
        assert.deepStrictEqual(sent[1]?.entry.results, results)
        assert.strictEqual(checked.length, 1)
      })
  )

  it.effect("accepts on a repeat the check written with a refused verdict left out", () =>
    Effect.gen(function* () {
      const reviewed = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b5")
      // As the Coordinator keeps keys: a key it has answers as the first
      // write did, before anything is checked. The answer to the reduced
      // write is lost.
      const kept = new Map<string, { readonly entry: Entry; readonly cursor: number }>()
      const checked: Array<string> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.gen(function* () {
              const before = kept.get(payload.idempotencyKey)
              if (before !== undefined) return before
              if (payload.entry.stale?.some(({ decisionId }) => decisionId === reviewed))
                return yield* new InvalidDecisionReference({ entryId: reviewed, problem: "stale" })
              const { body: _, ...rest } = entryOf(payload.entry, agent)
              kept.set(payload.idempotencyKey, {
                entry: { ...rest, body: payload.entry, session: payload.session },
                cursor: 1
              })
              return yield* new StoreError({ message: "The answer was lost" })
            })
        },
        { run: { ...staleRun, decisionIds, staleIds: [approved, reviewed] }, checked }
      )
      const asked = {
        results,
        stale: [...verdicts, { decisionId: reviewed, verdict: "holds", reason: "Still holds." }],
        undeclared: ""
      }
      const lost = yield* mcp.callTool({ name: "write_check", arguments: asked })
      assert.isTrue(lost.isError)
      assert.strictEqual(checked.length, 0)
      const repeated = yield* mcp.callTool({ name: "write_check", arguments: asked })
      assert.isFalse(repeated.isError)
      assert.strictEqual(checked.length, 1)
      assert.deepStrictEqual([...kept.values()][0]?.entry.body, {
        type: "check",
        checkedTurn: { id: run.reportingSessionId, turn: 6 },
        results,
        stale: verdicts,
        undeclared: ""
      })
    })
  )

  it.effect("keeps a refusal that is not about a verdict's decision", () =>
    Effect.gen(function* () {
      const sent: Array<unknown> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.suspend(() => {
              sent.push(payload)
              return Effect.fail(
                new InvalidDecisionReference({ entryId: first, problem: "outside_checked_turn" })
              )
            })
        },
        { run: { ...staleRun, decisionIds } }
      )
      const result = yield* mcp.callTool({
        name: "write_check",
        arguments: { results, stale: verdicts, undeclared: "" }
      })
      assert.isTrue(result.isError)
      assert.strictEqual(sent.length, 1)
    })
  )

  it.effect("refuses a stale verdict on a decision it was not given, or one left out", () =>
    Effect.gen(function* () {
      const writes: Array<unknown> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.sync(() => {
              writes.push(payload)
              return Effect.die("not written")
            }).pipe(Effect.flatten)
        },
        { run: { ...staleRun, decisionIds } }
      )
      const refused = (arguments_: object, said: string) =>
        Effect.gen(function* () {
          const result = yield* mcp.callTool({ name: "write_check", arguments: arguments_ })
          assert.isTrue(result.isError)
          assert.include(textOf(result), said)
        })
      // A decision of its own turn is not one it judges as stale.
      yield* refused(
        {
          results,
          stale: [...verdicts, { decisionId: first, verdict: "holds", reason: "Still." }],
          undeclared: ""
        },
        `you were not given ${first} to judge as stale`
      )
      yield* refused({ results, undeclared: "" }, `there is no stale verdict for ${approved}`)
      const unknown = yield* mcp
        .callTool({
          name: "write_check",
          arguments: { results, stale: [{ ...verdicts[0], verdict: "gone" }], undeclared: "" }
        })
        .pipe(Effect.flip)
      assert.include(unknown.message, '"upended" | "holds"')
      // An ordinary checker, given no approved decision, takes no verdict.
      const plain = yield* client(undefined, { run })
      const extra = yield* plain.callTool({
        name: "write_check",
        arguments: { results, stale: verdicts, undeclared: "" }
      })
      assert.isTrue(extra.isError)
      assert.include(textOf(extra), `you were not given ${approved} to judge as stale`)
      assert.deepStrictEqual(writes, [])
    })
  )

  it.effect("writes one check per checker, also when two different ones come at once", () =>
    Effect.gen(function* () {
      // As the Coordinator keeps keys (`WorkstreamStore`): a repeat of a key
      // for the same operation answers with the first write, whatever it says.
      const kept = new Map<string, { readonly entry: Entry; readonly cursor: number }>()
      const written: Array<string> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.sync(() => {
              const before = kept.get(payload.idempotencyKey)
              if (before !== undefined) return before
              const { body: _, ...rest } = entryOf(payload.entry, agent)
              const answer = {
                entry: { ...rest, body: payload.entry, session: payload.session },
                cursor: 1
              }
              kept.set(payload.idempotencyKey, answer)
              written.push(JSON.stringify(payload.entry))
              return answer
            })
        },
        { run }
      )
      const [one, two] = yield* Effect.all(
        [
          mcp.callTool({ name: "write_check", arguments: { results, undeclared: "" } }),
          mcp.callTool({
            name: "write_check",
            arguments: { results, undeclared: "Something else." }
          })
        ],
        { concurrency: "unbounded" }
      )
      assert.strictEqual(written.length, 1)
      assert.deepStrictEqual([one.isError, two.isError].toSorted(), [false, true])
      assert.include(textOf(one.isError ? one : two), "written your check already")
      // And once it is recorded, another is refused before it is sent.
      const after = yield* client(undefined, { run: { ...run, checkId } })
      const refused = yield* after.callTool({
        name: "write_check",
        arguments: { results, undeclared: "" }
      })
      assert.include(textOf(refused), "written your check already")
    })
  )
})

const workflowId = (n: number) =>
  WorkflowId.make(`01a29e15-8a34-7be1-a519-${String(n).padStart(12, "0")}`)
const named = (name: string, over: object = {}) => ({
  name: "write_workflow",
  arguments: { name, definition: exampleDefinition, ...over }
})

describe("Kunkodo's workflow tools", () => {
  type Saved = Parameters<NonNullable<ManagerHandlers["WriteWorkflowVersion"]>>[0]

  /** A Coordinator with a library, refusing what the real one does. */
  const library = () => {
    const saves: Array<Saved> = []
    const workflows: Array<Workflow> = []
    const versions: Array<WorkflowVersion> = []
    type Answer = { workflow: Workflow; version: WorkflowVersion; cursor: number }
    const answers = new Map<string, Answer>()
    const handlers: ManagerHandlers = {
      ListWorkflows: () => Effect.succeed({ workflows }),
      GetWorkflow: ({ workflowId: id, version: wanted }) =>
        Effect.gen(function* () {
          const workflow = workflows.find((one) => one.id === id)
          if (workflow === undefined) return yield* new WorkflowNotFound({ workflowId: id })
          const number = wanted ?? workflow.latestVersion
          const version = versions.find((one) => one.workflowId === id && one.version === number)
          if (version === undefined)
            return yield* new WorkflowNotFound({ workflowId: id, version: number })
          return { workflow, version }
        }),
      WriteWorkflowVersion: (payload) =>
        Effect.gen(function* () {
          saves.push(payload)
          const before = answers.get(payload.idempotencyKey)
          if (before !== undefined) return before
          const definition = yield* readWorkflowDefinition(payload.definition)
          const { versionOf } = payload
          const at = workflows.findIndex(({ id }) => id === versionOf?.workflowId)
          const current = workflows[at]
          if (versionOf !== undefined) {
            if (current === undefined)
              return yield* new WorkflowNotFound({ workflowId: versionOf.workflowId })
            if (current.latestVersion !== versionOf.basedOn)
              return yield* new WorkflowVersionConflict({
                workflowId: current.id,
                latestVersion: current.latestVersion
              })
          }
          const holder = workflows.find(({ name }) => name === definition.name)
          if (holder !== undefined && holder !== current)
            return yield* new WorkflowNameTaken({
              workflowName: definition.name,
              workflowId: holder.id
            })
          const workflow: Workflow = {
            id: current?.id ?? workflowId(workflows.length + 1),
            name: definition.name,
            latestVersion: (current?.latestVersion ?? 0) + 1,
            createdAt: 1,
            updatedAt: 1
          }
          const version: WorkflowVersion = {
            workflowId: workflow.id,
            version: workflow.latestVersion,
            author: { type: "agent", name: payload.agent },
            session: payload.session,
            createdAt: 1,
            body: { type: "data", definition }
          }
          if (current === undefined) workflows.push(workflow)
          else workflows[at] = workflow
          versions.push(version)
          const answer = { workflow, version, cursor: versions.length }
          answers.set(payload.idempotencyKey, answer)
          return answer
        })
    }
    return { saves, workflows, versions, handlers }
  }

  it.effect("save a workflow as the session, in its turn, and say who can enable it", () =>
    Effect.gen(function* () {
      const { saves, handlers } = library()
      const mcp = yield* client(handlers, { turn: 4, kind: "claude", unvouchedEvent: true })
      const saved = yield* mcp.callTool(named("Review decisions"))
      assert.isFalse(saved.isError)
      assert.deepInclude(saved.structuredContent, {
        workflowId: workflowId(1),
        name: "Review decisions",
        version: 1
      })
      assert.include(textOf(saved), "The engineer can enable it from the Workflows page")
      const [save] = saves
      assert.match(save?.idempotencyKey ?? "", /^call:write_workflow:/)
      assert.deepStrictEqual(save, {
        session: { id: sessionId, turn: 4, unvouchedEvent: true },
        agent: "Claude",
        definition: { name: "Review decisions", ...exampleDefinition },
        idempotencyKey: save?.idempotencyKey ?? ""
      })

      // An agent that copies the name into the definition means the same.
      const copied = yield* client(library().handlers)
      const twice = yield* copied.callTool(
        named("Review decisions", {
          definition: { name: "Review decisions", ...exampleDefinition }
        })
      )
      assert.isFalse(twice.isError)
    })
  )

  it.effect("read a workflow by id or name, ready to be sent back as its next version", () =>
    Effect.gen(function* () {
      const { saves, handlers } = library()
      const mcp = yield* client(handlers)
      yield* mcp.callTool(named("Review decisions"))
      for (const which of [
        { id: workflowId(1) },
        { name: "Review decisions" },
        { name: "REVIEW decisions" }
      ]) {
        const read = yield* mcp.callTool({ name: "get_workflow", arguments: which })
        assert.isFalse(read.isError)
        assert.deepStrictEqual<unknown>(read.structuredContent, {
          workflow: {
            id: workflowId(1),
            name: "Review decisions",
            latestVersion: 1,
            createdAt: 1,
            updatedAt: 1
          },
          version: {
            version: 1,
            name: "Review decisions",
            author: agent,
            session: { id: sessionId, turn: 3 },
            createdAt: 1
          },
          whole: true,
          definition: exampleDefinition
        })
      }

      // Renamed by its second version, it is found by the new name.
      const next = yield* mcp.callTool(
        named("Check decisions", { basedOn: { workflowId: workflowId(1), version: 1 } })
      )
      assert.isFalse(next.isError)
      assert.include(textOf(next), "until the engineer accepts version 2")
      assert.deepStrictEqual(saves.at(-1)?.versionOf, { workflowId: workflowId(1), basedOn: 1 })
      const first = yield* mcp.callTool({
        name: "get_workflow",
        arguments: { name: "Check decisions", version: 1 }
      })
      assert.deepNestedInclude(first.structuredContent, {
        "workflow.latestVersion": 2,
        "version.name": "Review decisions"
      })
    })
  )

  it.effect("cut a name longer than any that is saved today, and say how long it is", () =>
    Effect.gen(function* () {
      const { workflows, versions, handlers } = library()
      const mcp = yield* client(handlers)
      yield* mcp.callTool(named("Review decisions"))
      const name = "\u4e2d".repeat(22_000)
      const [version] = versions
      assert(version?.body.type === "data")
      workflows[0] = { ...workflows[0]!, name }
      versions[0] = {
        ...version,
        author: { ...version.author, name },
        body: { type: "data", definition: { ...version.body.definition, name } }
      }
      const shown = { ...workflows[0], name: "\u4e2d".repeat(100), nameLength: 22_000 }
      const list = yield* mcp.callTool({ name: "list_workflows", arguments: {} })
      assert.isAtMost(Buffer.byteLength(textOf(list)), maxAnswerBytes)
      assert.deepStrictEqual<unknown>(list.structuredContent, { workflows: [shown] })
      const read = yield* mcp.callTool({
        name: "get_workflow",
        arguments: { id: workflowId(1) }
      })
      assert.isAtMost(Buffer.byteLength(textOf(read)), maxAnswerBytes)
      assert.deepInclude(read.structuredContent, { workflow: shown, whole: true })
      const missing = yield* mcp.callTool({
        name: "get_workflow",
        arguments: { id: workflowId(1), step: "none" }
      })
      assert.isAtMost(Buffer.byteLength(textOf(missing)), maxAnswerBytes)
    })
  )

  it.effect("say what to change when a workflow is refused", () =>
    Effect.gen(function* () {
      const { workflows, handlers } = library()
      const mcp = yield* client(handlers)
      yield* mcp.callTool(named("Review decisions"))
      yield* mcp.callTool(named("Another"))
      yield* mcp.callTool(named("Another", { basedOn: { workflowId: workflowId(2), version: 1 } }))
      const [review, retry] = exampleDefinition.steps
      const manual = { type: "manual" }
      const uncapped = { ...retry, cap: undefined }
      const refusals: ReadonlyArray<readonly [object, ReadonlyArray<string>]> = [
        // The reader's, of the shape and of the paths through the steps.
        [
          named("New", { definition: { trigger: { type: "webhook" }, steps: [review] } }),
          ["Nothing was saved.", "- trigger: Expected an object whose type is one of: event"]
        ],
        [
          named("New", { definition: { trigger: manual, steps: [review, uncapped] } }),
          ['- Step "retry" goes back to "review", so it needs a cap']
        ],
        [named(" Padded "), ["- name: Expected one line with no space before or after it"]],
        [
          named("Review decisions"),
          [`the workflow ${workflowId(1)} has the name "Review decisions" already`, "`basedOn`"]
        ],
        [
          named("Another", { basedOn: { workflowId: workflowId(2), version: 1 } }),
          ["has a newer version, 2, whose changes yours would drop", "get_workflow"]
        ],
        [
          named("Another", { basedOn: { workflowId: workflowId(2), version: 8 } }),
          ["has no version 8. Its latest is 2. Read that version again", "naming version 2"]
        ],
        [
          named("New", { basedOn: { workflowId: workflowId(9), version: 1 } }),
          ["Nothing was saved: there is no workflow with the id"]
        ],
        [
          named("New", { definition: { name: "Old", ...exampleDefinition } }),
          ["the definition has a name of its own"]
        ],
        // The mode is refused here, with the rest that is wrong.
        [
          named("New", {
            definition: { trigger: manual, steps: [{ ...review, mode: "default" }, uncapped] }
          }),
          [
            'steps[0].mode: "default" is not a mode of codex. Its modes: read-only, read-only-never-ask, workspace,',
            "it needs a cap"
          ]
        ]
      ]
      for (const [call, said] of refusals) {
        const refused = yield* mcp.callTool(call as ReturnType<typeof named>)
        assert.isTrue(refused.isError)
        for (const words of said) assert.include(textOf(refused), words)
      }
      // A misspelled field is refused, not dropped to make a new workflow.
      const misspelled = yield* mcp
        .callTool(named("New", { based_on: { workflowId: workflowId(2), version: 2 } }))
        .pipe(Effect.flip)
      assert.include(misspelled.message, "based_on")
      const text = yield* mcp
        .callTool(named("New", { definition: JSON.stringify(exampleDefinition) }))
        .pipe(Effect.flip)
      assert.match(text.message, /object/i)
      assert.lengthOf(workflows, 2)
    })
  )

  it.effect("save nothing before the session's first turn, or without the Coordinator", () =>
    Effect.gen(function* () {
      const { saves, handlers } = library()
      const early = yield* client(handlers, { turn: 0 })
      assert.isTrue((yield* early.callTool(named("Early"))).isError)
      assert.deepStrictEqual(saves, [])
      const down = yield* client(undefined)
      const lost = yield* down.callTool(named("Lost"))
      assert.include(textOf(lost), "it is not running, so nothing was written")
      const read = yield* down.callTool({ name: "list_workflows", arguments: {} })
      assert.include(textOf(read), "so nothing was read")
    })
  )

  it.effect("say which workflow or version there is not", () =>
    Effect.gen(function* () {
      const mcp = yield* client(library().handlers)
      yield* mcp.callTool(named("Review decisions"))
      for (const [arguments_, said] of [
        [{ name: "Reviews" }, 'There is no workflow named "Reviews". list_workflows'],
        [{ id: workflowId(7) }, `There is no workflow with the id ${workflowId(7)}.`],
        [{ name: "Review decisions", version: 3 }, "that has a version 3"],
        [{ name: "Review decisions", step: "fix" }, 'has no step "fix"'],
        [{}, "Give either the workflow's `id` or its `name`"],
        [{ id: workflowId(1), name: "Review decisions" }, "Give either"]
      ] as const) {
        const missing = yield* mcp.callTool({ name: "get_workflow", arguments: arguments_ })
        assert.isTrue(missing.isError)
        assert.include(textOf(missing), said)
      }
    })
  )

  it.effect("read a later version's step as it was sent, and refuse a later kind in words", () =>
    Effect.gen(function* () {
      const { versions, handlers } = library()
      const mcp = yield* client(handlers)
      yield* mcp.callTool(named("Later"))
      const wait = { type: "wait", id: "pause", for: "a day" } as const
      const [version] = versions
      assert(version?.body.type === "data")
      const { definition } = version.body
      versions[0] = {
        ...version,
        body: {
          type: "data",
          definition: { ...definition, steps: [{ type: "unknown", raw: wait }] }
        }
      }
      const read = { name: "get_workflow", arguments: { name: "Later" } }
      assert.deepNestedInclude((yield* mcp.callTool(read)).structuredContent, {
        "definition.steps": [wait]
      })
      // One with a field of its own comes as it was saved too, whole and outlined.
      const { name, trigger, steps } = definition
      const later = { name, trigger, steps, concurrency: 1 } as Schema.JsonObject
      const known = { ...later, steps: exampleDefinition.steps }
      versions[0] = {
        ...version,
        body: { type: "unknown", raw: { type: "data", definition: known } }
      }
      const { name: _, ...shown } = known as Schema.JsonObject
      assert.deepInclude((yield* mcp.callTool(read)).structuredContent, {
        whole: true,
        definition: shown
      })
      const prompt = "p".repeat(12_000)
      versions[0] = {
        ...version,
        body: {
          type: "unknown",
          raw: {
            type: "data",
            definition: { ...later, steps: [{ id: "a", type: "agent", prompt }] }
          }
        }
      }
      const outlined = yield* mcp.callTool(read)
      assert.isAtMost(Buffer.byteLength(textOf(outlined)), maxAnswerBytes)
      assert.deepNestedInclude(outlined.structuredContent, {
        whole: false,
        "outline.otherFields": { concurrency: 1 }
      })
      versions[0] = { ...version, body: { type: "unknown", raw: { type: "code" } } }
      const refused = yield* mcp.callTool(read)
      assert.isTrue(refused.isError)
      assert.include(textOf(refused), "uses features this Agent Manager does not know")
    })
  )

  it.effect("save what is asked for again, where the name and the version allow it", () =>
    Effect.gen(function* () {
      const { workflows, versions, handlers } = library()
      const mcp = yield* client(handlers)
      yield* mcp.callTool(named("Review decisions"))
      assert.include(textOf(yield* mcp.callTool(named("Review decisions"))), "already")
      const renamed = named("Check decisions", {
        basedOn: { workflowId: workflowId(1), version: 1 }
      })
      yield* mcp.callTool(renamed)
      assert.include(textOf(yield* mcp.callTool(renamed)), "a newer version, 2")
      assert.lengthOf(versions, 2)
      // The name is free now, so the first call again is another workflow.
      const again = yield* mcp.callTool(named("Review decisions"))
      assert.isFalse(again.isError)
      assert.deepInclude(again.structuredContent, { workflowId: workflowId(2), version: 1 })
      assert.deepStrictEqual(
        workflows.map(({ name }) => name),
        ["Check decisions", "Review decisions"]
      )
    })
  )

  it.effect("repeat a save that was not confirmed under its own key, whatever came between", () =>
    Effect.gen(function* () {
      const { workflows, versions, handlers } = library()
      const save = handlers.WriteWorkflowVersion!
      let losing = true
      // It commits, and its answer is lost.
      const mcp = yield* client({
        ...handlers,
        WriteWorkflowVersion: (...call) =>
          Effect.tap(save(...call) as ReturnType<typeof save> & Effect.Effect<any, any>, () =>
            losing
              ? Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }) as never)
              : Effect.void
          )
      })
      const first = named("Review decisions")
      const retryOf = (answer: Parameters<typeof textOf>[0]) =>
        /`retry`: "([^"]+)"/.exec(textOf(answer))?.[1]
      const lost = yield* mcp.callTool(first)
      assert.isTrue(lost.isError)
      const retry = retryOf(lost)
      assert.isDefined(retry)
      // Lost again, it is still the same call.
      const twice = yield* mcp.callTool(named("Review decisions", { retry }))
      assert.strictEqual(retryOf(twice), retry)
      losing = false

      // Another session renames it, so its name would not stop a second one.
      const elsewhere = yield* client(handlers)
      const renamed = yield* elsewhere.callTool(
        named("Check decisions", { basedOn: { workflowId: workflowId(1), version: 1 } })
      )
      assert.isFalse(renamed.isError)

      for (const [change, said] of [
        [{ retry, definition: { ...exampleDefinition, trigger: { type: "manual" } } }, "not what"],
        [{ retry, basedOn: { workflowId: workflowId(1), version: 2 } }, "not what"],
        [{ retry: "again" }, "not one that an unconfirmed save gave"]
      ] as const) {
        const refused = yield* mcp.callTool(named("Review decisions", change))
        assert.isTrue(refused.isError)
        assert.include(textOf(refused), said)
      }
      assert.include(textOf(yield* mcp.callTool(named("Another", { retry }))), "not what")

      const repeated = yield* mcp.callTool(named("Review decisions", { retry }))
      assert.isFalse(repeated.isError)
      assert.deepInclude(repeated.structuredContent, { workflowId: workflowId(1), version: 1 })
      assert.lengthOf(workflows, 1)
      assert.lengthOf(versions, 2)
    })
  )

  it.effect("tell a workflow whose name looks like an id from the one with that id", () =>
    Effect.gen(function* () {
      const mcp = yield* client(library().handlers)
      yield* mcp.callTool(named("Review decisions"))
      yield* mcp.callTool(named(workflowId(1)))
      const read = (which: object) =>
        mcp
          .callTool({ name: "get_workflow", arguments: { ...which } })
          .pipe(Effect.map(({ structuredContent }) => structuredContent))
      assert.deepNestedInclude(yield* read({ id: workflowId(1) }), {
        "workflow.name": "Review decisions"
      })
      assert.deepNestedInclude(yield* read({ name: workflowId(1) }), {
        "workflow.id": workflowId(2)
      })
    })
  )

  // Codex cuts the middle out of an answer over 12,000 bytes (0014).
  it.effect("give a large definition in answers no agent cuts, which make it whole again", () =>
    Effect.gen(function* () {
      const { versions, handlers } = library()
      const mcp = yield* client(handlers)
      const url = "https://github.com/acme/app/pull/12"
      const steps = [
        ...Array.from({ length: 48 }, (_, n) => ({
          ...exampleDefinition.steps[0]!,
          id: `step_${n}_${"x".repeat(40)}`,
          prompt: `${n}: ${"w".repeat(300)}`
        })),
        {
          id: "talk",
          type: "write",
          target: { type: "address", url },
          action: { type: "comment", text: `"a"\n\u0101\u{1f600}\u0001`.repeat(2000) }
        },
        {
          id: "label",
          type: "write",
          target: { type: "address", url: `${url}#${"x".repeat(2000)}` },
          action: {
            type: "labels",
            add: Array.from({ length: 20 }, (_, n) => `${n}${"\u4e2d".repeat(48)}`),
            remove: Array.from({ length: 20 }, (_, n) => `${n}-${"\u4e2d".repeat(47)}`)
          }
        }
      ]
      const definition = { trigger: exampleDefinition.trigger, steps }
      const name = "\u4e2d".repeat(100)
      const saved = yield* mcp.callTool(named(name, { definition }))
      assert.isFalse(saved.isError, textOf(saved))
      const read = Effect.fnUntraced(function* (more: object) {
        const answer = yield* mcp.callTool({
          name: "get_workflow",
          arguments: { name, ...more }
        })
        assert.isFalse(answer.isError)
        assert.isAtMost(Buffer.byteLength(textOf(answer)), maxAnswerBytes)
        return answer.structuredContent as any
      })

      const outlined: Array<any> = []
      let fromStep: number | undefined
      do {
        const page: any = yield* read(fromStep === undefined ? {} : { fromStep })
        assert.isFalse(page.whole)
        assert.notProperty(page, "definition")
        assert.strictEqual(page.outline.stepCount, steps.length)
        for (const { index, step } of page.outline.shownSteps) {
          assert.strictEqual(index, outlined.length)
          outlined.push(step)
        }
        fromStep = page.nextStep
      } while (fromStep !== undefined)
      assert.deepStrictEqual(
        outlined.map(({ id }) => id),
        steps.map(({ id }) => id)
      )
      assert.deepStrictEqual(outlined[0].prompt, {
        cut: `0: ${"w".repeat(197)}`,
        length: 303
      })

      const whole: Array<any> = []
      for (const { id } of outlined) {
        const first = yield* read({ step: id })
        if (first.text === undefined) {
          whole.push(first.step)
          continue
        }
        const parts = [first.text]
        while (parts.at(-1).next !== undefined)
          parts.push((yield* read({ step: id, from: parts.at(-1).next })).text)
        assert.isAbove(parts.length, 1)
        const text = parts.map(({ part }) => part).join("")
        assert.strictEqual(text.length, first.step.action.text.length)
        whole.push({ ...first.step, action: { ...first.step.action, text } })
      }
      assert.deepStrictEqual<unknown>(whole, steps)

      // An outline sent back is refused, not saved as if it were the text.
      const [version] = versions
      const back = yield* mcp.callTool(
        named(name, {
          definition: { trigger: definition.trigger, steps: outlined.slice(0, 1) },
          basedOn: { workflowId: version!.workflowId, version: 1 }
        })
      )
      assert.include(textOf(back), "steps[0].prompt: Expected string")
    })
  )

  it.effect("never take an outline for a definition, even one with nothing cut in it", () =>
    Effect.gen(function* () {
      const { versions, handlers } = library()
      const mcp = yield* client(handlers)
      const steps = Array.from({ length: 50 }, (_, n) => ({
        ...exampleDefinition.steps[0]!,
        id: `step_${n}`,
        prompt: "p".repeat(200)
      }))
      yield* mcp.callTool(
        named("Long", { definition: { trigger: exampleDefinition.trigger, steps } })
      )
      const read = yield* mcp.callTool({ name: "get_workflow", arguments: { name: "Long" } })
      const answer = read.structuredContent as any
      assert.isFalse(answer.whole)
      assert.isAbove(answer.nextStep, 0)
      const back = yield* mcp.callTool(
        named("Long", {
          definition: answer.definition ?? answer.outline,
          basedOn: { workflowId: workflowId(1), version: 1 }
        })
      )
      assert.isTrue(back.isError)
      assert.include(textOf(back), "steps is missing")
      assert.lengthOf(versions, 1)
      assert.isUndefined(answer.definition)
    })
  )

  it.effect("list the library in pages no agent cuts, missing none that is renamed", () =>
    Effect.gen(function* () {
      const { workflows, handlers } = library()
      const ids = Array.from({ length: 120 }, (_, n) => workflowId(n))
      for (const [n, id] of ids.entries())
        workflows.push({
          id,
          name: `${String(n).padStart(3, "0")}${"\u4e2d".repeat(97)}`,
          latestVersion: 1,
          createdAt: 1,
          updatedAt: 1
        })
      // The Coordinator lists them by name.
      workflows.reverse()
      const mcp = yield* client(handlers)
      const listed: Array<string> = []
      let after: string | undefined
      do {
        const result = yield* mcp.callTool({
          name: "list_workflows",
          arguments: after === undefined ? {} : { after }
        })
        assert.isAtMost(Buffer.byteLength(textOf(result)), maxAnswerBytes)
        const content = result.structuredContent as {
          readonly workflows: ReadonlyArray<Workflow>
          readonly next?: string
        }
        listed.push(...content.workflows.map(({ id }) => id))
        after = content.next
        // The last one, not read yet, takes a name before all of the page's.
        const last = workflows.findIndex(({ id }) => id === ids.at(-1))
        workflows[last] = { ...workflows[last]!, name: "000" }
      } while (after !== undefined)
      assert.deepStrictEqual(listed, ids)
    })
  )
})
