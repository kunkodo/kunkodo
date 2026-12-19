import { assert, describe, it } from "@effect/vitest"
import {
  type AgentKind,
  type Entry,
  EntryId,
  IdempotencyKeyReused,
  type SessionWorkstreamStart,
  NotSessionWorkstream,
  SessionId,
  SessionNotAttached,
  type Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Layer, Option } from "effect"
import { McpProtocol, McpServer, McpTest } from "effect/ai"
import { kunkodoCheckerTools, kunkodoToolNames } from "./AgentMcp.ts"
import { Checker } from "./Checker.ts"
import { type CheckerRun, CheckerStore } from "./CheckerStore.ts"
import {
  KunkodoTools,
  KunkodoToolsLive,
  checkKey,
  KunkodoToolVisibility,
  McpCaller,
  whyNoWorkstream,
  writeKey
} from "./KunkodoTools.ts"
import { McpTokens } from "./McpTokens.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"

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

/** What the fake Coordinator was asked to write. */
type Written = Parameters<NonNullable<ManagerHandlers["WriteSessionEntry"]>>[0]

/**
 * The tools as an agent reaches them, through Effect's MCP server, for a
 * session in the turn given, against a Coordinator faked by `handlers`.
 */
const client = (
  handlers: ManagerHandlers | undefined,
  {
    turn = 3,
    kind = "codex",
    start = Option.none(),
    run,
    reported = [],
    checked = []
  }: {
    readonly turn?: number
    readonly kind?: AgentKind
    /** How the session's start went, as `McpTokens.startOf` gives it. */
    readonly start?: Option.Option<SessionWorkstreamStart | null>
    /** Makes the session a checker of this. */
    readonly run?: CheckerRun
    /** The reports that the checker was told of. */
    readonly reported?: Array<Entry>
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
  const checker = Layer.succeed(
    Checker,
    Checker.of({
      settings: Effect.die("not used"),
      setSettings: () => Effect.die("not used"),
      reported: (_session, report) =>
        Effect.sync(() => {
          reported.push(report)
        })
    })
  )
  const checkerStore = Layer.succeed(
    CheckerStore,
    CheckerStore.of({
      settings: Effect.die("not used"),
      setSettings: () => Effect.die("not used"),
      recordSnapshot: () => Effect.die("not used"),
      pendingReports: Effect.die("not used"),
      clearPending: () => Effect.die("not used"),
      snapshot: () => Effect.die("not used"),
      run: () => Effect.succeed(Option.fromNullishOr(run)),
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
      turnOf: () => Effect.succeed(turn),
      startOf: () => Effect.succeed(start)
    })
  )
  return McpTest.makeClient(
    McpServer.toolkit(KunkodoTools).pipe(
      Layer.provide(KunkodoToolVisibility.layer),
      Layer.provide(Caller.layer),
      Layer.provide(KunkodoToolsLive),
      Layer.provide([fakeCoordinator(undefined, handlers), tokens, checker, checkerStore])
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

describe("Kunkodo's MCP tools", () => {
  it.effect("are the tools the agents are told of, each annotated", () =>
    Effect.gen(function* () {
      const mcp = yield* client(undefined)
      const { tools } = yield* mcp.listTools()
      assert.deepStrictEqual(
        tools.map(({ name }) => name),
        kunkodoToolNames.filter((name) => name !== "write_check")
      )
      for (const { name, annotations } of tools) {
        const reads = !name.startsWith("write_") && name !== "create_workstream"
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
          reportId: report.id,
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

  it.effect("records a decision with what it leaves out filled in", () =>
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

  it.effect("tells the checker of a report once it is written, and of nothing else", () =>
    Effect.gen(function* () {
      const reported: Array<Entry> = []
      const { handlers } = recording()
      const mcp = yield* client(handlers, { reported })
      yield* mcp.callTool({ name: "write_note", arguments: { workstreamId: own, text: "A note" } })
      const result = yield* mcp.callTool({
        name: "write_report",
        arguments: { workstreamId: own, text: "Done." }
      })
      assert.isFalse(result.isError)
      assert.deepStrictEqual(
        reported.map(({ body }) => body),
        [{ type: "report", text: "Done." }]
      )

      const refused = yield* client(
        { WriteSessionEntry: () => Effect.fail(new SessionNotAttached({ sessionId })) },
        { reported }
      )
      yield* refused.callTool({
        name: "write_report",
        arguments: { workstreamId: own, text: "Lost." }
      })
      assert.strictEqual(reported.length, 1)
    })
  )

  const reportId = EntryId.make("01a28d6d-51b4-7691-9683-0000000000aa")
  const first = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b1")
  const second = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b2")
  const decisionIds = [first, second]
  const run: CheckerRun = {
    reportId,
    reportingSessionId: SessionId.make("01a28d6d-51b4-7691-9683-0000000000cc"),
    workstreamId: own,
    decisionIds,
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

      const ordinary = yield* client(undefined)
      const check = yield* ordinary
        .callTool({
          name: "write_check",
          arguments: { reportId, results, undeclared: "" }
        })
        .pipe(Effect.flip)
      assert.match(check.message, /not found/i)
    })
  )

  it.effect("writes a checker's check of its report, as the session, in its turn", () =>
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
      const asked = { reportId, results, undeclared: "A new dependency." }
      const result = yield* mcp.callTool({ name: "write_check", arguments: asked })
      assert.isFalse(result.isError)
      assert.deepStrictEqual(writes, [
        {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          workstreamId: own,
          entry: { type: "check", reportId, results, undeclared: "A new dependency." },
          idempotencyKey: checkKey(reportId)
        }
      ])
      assert.strictEqual(checked.length, 1)
    })
  )

  it.effect("refuses a check of another report, or of decisions it was not given", () =>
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
        { reportId: elsewhere, results, undeclared: "" },
        `you check the report ${reportId}, and no other`
      )
      yield* refused(
        {
          reportId,
          results: [...results, { decisionId: elsewhere, result: "unsupported", reason: "?" }],
          undeclared: ""
        },
        `you were not given ${elsewhere}`
      )
      yield* refused(
        { reportId, results: results.slice(0, 1), undeclared: "" },
        `there is no result for ${second}`
      )
      yield* refused(
        { reportId, results: [results[0], results[0], results[1]], undeclared: "" },
        "Expected distinct decision ids"
      )
      assert.deepStrictEqual(writes, [])
    })
  )

  it.effect("writes one check per checker, also when two different ones come at once", () =>
    Effect.gen(function* () {
      // As the Coordinator keeps keys: a repeat answers as the first, and the
      // same key for another check is refused.
      const kept = new Map<string, string>()
      const written: Array<string> = []
      const mcp = yield* client(
        {
          WriteSessionCheck: (payload) =>
            Effect.gen(function* () {
              const said = JSON.stringify(payload.entry)
              const before = kept.get(payload.idempotencyKey)
              if (before !== undefined && before !== said)
                return yield* new IdempotencyKeyReused({ operation: "WriteSessionCheck" })
              if (before === undefined) {
                kept.set(payload.idempotencyKey, said)
                written.push(said)
              }
              const { body: _, ...rest } = entryOf(payload.entry, agent)
              return {
                entry: { ...rest, body: payload.entry, session: payload.session },
                cursor: 1
              }
            })
        },
        { run }
      )
      const [one, two] = yield* Effect.all(
        [
          mcp.callTool({ name: "write_check", arguments: { reportId, results, undeclared: "" } }),
          mcp.callTool({
            name: "write_check",
            arguments: { reportId, results, undeclared: "Something else." }
          })
        ],
        { concurrency: "unbounded" }
      )
      assert.strictEqual(written.length, 1)
      assert.deepStrictEqual([one.isError, two.isError].toSorted(), [false, true])
      assert.include(textOf(one.isError ? one : two), "written your check of this report already")
      // And once it is recorded, another is refused before it is sent.
      const after = yield* client(undefined, { run: { ...run, checkId: reportId } })
      const refused = yield* after.callTool({
        name: "write_check",
        arguments: { reportId, results, undeclared: "" }
      })
      assert.include(textOf(refused), "written your check of this report already")
    })
  )
})
