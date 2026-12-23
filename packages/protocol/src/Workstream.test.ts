import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { unknownType } from "./Extensible.ts"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  AgentEntryInput,
  Link,
  LinkInput,
  makeLink,
  ChangeEnvelope,
  CheckEntryInput,
  CoordinatorIdempotencyKey,
  Entry,
  EntryId,
  EvidenceEntryInput,
  maxEvidenceDiffLength,
  maxEvidenceFileHunks,
  maxEvidenceFiles,
  maxEvidencePathLength,
  ManagerId,
  OutlinedEntry,
  outlineEntry,
  PersonEntryInput,
  PointerEntryInput,
  ProjectId,
  SessionId,
  ToolCallId,
  WorkflowId,
  WorkflowPointerInput,
  WorkflowRunId,
  Workstream,
  WorkstreamId
} from "./index.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const entryId = EntryId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const otherId = EntryId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const sessionId = SessionId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0b")

const workstream: Workstream = {
  id: workstreamId,
  title: "Workstream Coordinator core",
  brief: "Build the *core*.",
  stage: "active",
  links: [
    { kind: "path", target: "docs/ideas/kunkodo.md", label: "design" },
    { kind: "url", target: "https://x.test" },
    {
      kind: "pull-request",
      target: "https://github.com/kunkodo/kunkodo/pull/5",
      forge: { provider: "github", repo: "kunkodo/kunkodo", number: 5 }
    }
  ],
  createdAt: 1,
  updatedAt: 2
}

const decision = {
  type: "decision",
  choice: "Use SQLite.",
  optionsRejected: "- PGlite: pre-1.0.",
  rationale: "It is everywhere.",
  authority: "own-call",
  needsReview: true,
  supersedes: [otherId],
  links: []
} as const

const entry: Entry = {
  id: entryId,
  workstreamId,
  author: { type: "agent", name: "claude" },
  session: { id: sessionId, turn: 3 },
  createdAt: 5,
  body: decision
}

const check = {
  type: "check",
  checkedTurn: { id: sessionId, turn: 3 },
  results: [{ decisionId: otherId, result: "unsupported", reason: "No test ran." }],
  undeclared: "A dependency was added."
} as const

const evidence = {
  type: "evidence",
  turn: { id: sessionId, turn: 3 },
  decisions: [otherId],
  lateDecisions: [entryId],
  project: ProjectId.make("01a27717-87aa-7c2e-9d1a-2b3c4d5e6f70"),
  commits: [{ sha: "a".repeat(40), subject: "Add the store" }],
  files: [
    {
      path: "src/Store.ts",
      status: "modified",
      added: 3,
      removed: 1,
      hunks: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 4 }]
    },
    {
      path: "src/New.ts",
      previousPath: "src/Old.ts",
      status: "renamed",
      added: 0,
      removed: 0,
      hunks: []
    },
    { path: "logo.png", status: "added", added: 0, removed: 0, binary: true, hunks: [] }
  ],
  diff: "diff --git a/src/Store.ts b/src/Store.ts\n",
  cut: false,
  tests: [
    { command: "pnpm test", result: "passed", toolCallId: ToolCallId.make("call_1") },
    { command: "pytest -x", result: "unknown", toolCallId: ToolCallId.make("toolu_2") }
  ],
  span: { fromCursor: 10, toCursor: 42 }
} as const

const pointer = {
  type: "pointer",
  turn: { id: sessionId, turn: 3 },
  action: "pull_request_opened",
  link: {
    kind: "pull-request",
    target: "https://github.com/kunkodo/kunkodo/pull/10",
    forge: { provider: "github", repo: "kunkodo/kunkodo", number: 10 }
  },
  toolCallId: ToolCallId.make("call_7")
} as const

const writePointer = (action: string, kind: string | undefined, target: string) =>
  Schema.decodeUnknownEffect(PointerEntryInput)({
    ...pointer,
    action,
    link: { ...(kind === undefined ? {} : { kind }), target }
  })

const entryIds = (from: number, count: number) =>
  Array.from({ length: count }, (_, n) =>
    EntryId.make(`01a27717-87aa-7000-8000-${String(from + n).padStart(12, "0")}`)
  )

const many = <T>(count: number, item: T) => Array.from({ length: count }, () => item)

describe("Workstream schemas", () => {
  it.effect("round-trip workstreams, every kind of entry, and changes", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(Workstream, workstream)
      yield* assertRoundTrip(Entry, entry)
      // The Agent Manager's stamp of a turn that held an unvouched event.
      yield* assertRoundTrip(Entry, {
        ...entry,
        session: { id: sessionId, turn: 3, unvouchedEvent: true }
      })
      for (const body of [
        { type: "note", text: "Remember this." },
        { type: "report", text: "Done." },
        {
          type: "review",
          verdict: "approve",
          targets: [otherId],
          text: ""
        },
        { ...decision, authority: "externally-informed", sourceTrust: "vendor docs" }
      ] as const) {
        yield* assertRoundTrip(Entry, {
          ...entry,
          author: { type: "person", name: "James" },
          recordedBy: { type: "agent", name: "codex" },
          body
        })
      }
      const changes: ReadonlyArray<ChangeEnvelope> = [
        { cursor: 1, timestamp: 1, change: { type: "workstream", workstream } },
        { cursor: 2, timestamp: 1, change: { type: "entry", entry } },
        {
          cursor: 3,
          timestamp: 1,
          change: {
            type: "session_attached",
            attachment: { sessionId, workstreamId, attachedAt: 1 },
            movedFrom: workstreamId
          }
        },
        { cursor: 4, timestamp: 1, change: { type: "session_detached", sessionId, workstreamId } }
      ]
      for (const change of changes) yield* assertRoundTrip(ChangeEnvelope, change)
    })
  )

  // agent-manager-core 0011: a newer Coordinator never breaks an older client.
  it.effect("keeps kinds, stages, authorities and verdicts from a later version", () =>
    Effect.gen(function* () {
      const later = { type: "finding", detail: { line: 3 } }
      const read = yield* Schema.decodeUnknownEffect(Entry)({ ...entry, body: later })
      assert.deepStrictEqual(read.body, { type: "unknown", raw: later })
      yield* assertRoundTrip(Entry, read)

      const change = yield* Schema.decodeUnknownEffect(ChangeEnvelope)({
        cursor: 9,
        timestamp: 1,
        change: { type: "workflow_run", id: "x" }
      })
      assert.strictEqual(change.change.type, "unknown")

      yield* assertRoundTrip(Workstream, { ...workstream, stage: "archived" })
      yield* assertRoundTrip(Entry, { ...entry, author: { type: "checker", name: "check" } })
      yield* assertRoundTrip(Entry, {
        ...entry,
        body: { ...decision, authority: "delegated", sourceTrust: "team" }
      })
      yield* assertRoundTrip(Entry, {
        ...entry,
        body: { type: "review", verdict: "abstain", targets: [otherId], text: "" }
      })
    })
  )

  it.effect("still rejects a malformed entry of a known kind", () =>
    Effect.gen(function* () {
      for (const body of [
        { type: "note", text: "" },
        { type: "note" },
        { ...decision, choice: "" },
        { ...decision, sourceTrust: "only when externally informed" },
        { ...decision, supersedes: [otherId, otherId] },
        { type: "review", verdict: "approve", targets: [], text: "" },
        { type: "unknown", raw: { type: "x" } },
        { type: "note", text: "half \uD83D a pair" },
        { type: "note", text: "a \u0000 that Postgres cannot store" },
        { ...decision, authority: "externally-informed", sourceTrust: "x".repeat(201) },
        { ...decision, links: Array.from({ length: 101 }, () => ({ target: "x" })) }
      ]) {
        yield* assertRejected(Entry, { ...entry, body })
      }
      yield* assertRejected(Entry, { ...entry, session: { id: sessionId, turn: 0 } })
      yield* assertRejected(Workstream, { ...workstream, title: "" })
      yield* assertRejected(Workstream, { ...workstream, title: "x".repeat(201) })
      yield* assertRejected(Workstream, { ...workstream, title: "nul\u0000" })
      yield* assertRejected(CoordinatorIdempotencyKey, "key\u0000")
      yield* assertRoundTrip(CoordinatorIdempotencyKey, "key-1")
    })
  )

  it.effect(
    "requires source trust on new externally informed decisions and reads historical omissions",
    () =>
      Effect.gen(function* () {
        const external = { ...decision, authority: "externally-informed" } as const
        yield* assertRoundTrip(Entry, { ...entry, body: external })
        for (const input of [PersonEntryInput, AgentEntryInput]) {
          for (const value of [
            external,
            { ...external, sourceTrust: "" },
            { ...external, sourceTrust: "   " }
          ]) {
            const error = yield* Schema.decodeEffect(input)(value).pipe(Effect.flip)
            assert.match(error.message, /Say how far the source is trusted.*Unverified/)
          }
          yield* assertRoundTrip(input, { ...external, sourceTrust: "Unverified" })
        }
      })
  )

  it.effect("lets nobody write a value it does not know, and no agent write a review", () =>
    Effect.gen(function* () {
      const review = {
        type: "review",
        verdict: "approve",
        targets: [otherId],
        text: "Yes."
      } as const
      yield* assertRoundTrip(PersonEntryInput, review)
      yield* assertRejected(AgentEntryInput, review)
      yield* assertRoundTrip(AgentEntryInput, { type: "report", text: "Done." })
      yield* assertRejected(PersonEntryInput, { type: "report", text: "Done." })
      for (const input of [PersonEntryInput, AgentEntryInput]) {
        yield* assertRoundTrip(input, decision)
        yield* assertRejected(input, { ...decision, authority: "delegated" })
        yield* assertRejected(input, { type: "finding", detail: {} })
      }
      yield* assertRejected(PersonEntryInput, { ...review, verdict: "abstain" })
    })
  )

  describe("links", () => {
    const wsId = "01a27717-87aa-71ce-9bc3-15f47b72d671"

    it.effect("reads a link written before links had a kind as a url or a path", () =>
      Effect.gen(function* () {
        const read = yield* Schema.decodeUnknownEffect(Workstream)({
          ...workstream,
          links: [
            { target: "https://github.com/kunkodo/kunkodo/pull/5", label: "PR" },
            { target: "docs/ideas/kunkodo.md" }
          ]
        })
        // Never recognised as a forge item: it reads as it was written.
        assert.deepStrictEqual(read.links, [
          { kind: "url", target: "https://github.com/kunkodo/kunkodo/pull/5", label: "PR" },
          { kind: "path", target: "docs/ideas/kunkodo.md" }
        ])
        // And is written back with its kind.
        const encoded = yield* Schema.encodeEffect(Link)(read.links[1]!)
        assert.deepStrictEqual(encoded, { kind: "path", target: "docs/ideas/kunkodo.md" })
      })
    )

    it.effect("keeps a kind from a later version, with fields it does not know dropped", () =>
      Effect.gen(function* () {
        const read = yield* Schema.decodeUnknownEffect(Link)({
          kind: "merge-request",
          target: "https://gitlab.test/a/b/-/merge_requests/3",
          iid: 3
        })
        assert.deepStrictEqual(read, {
          kind: "merge-request",
          target: "https://gitlab.test/a/b/-/merge_requests/3"
        })
        yield* assertRoundTrip(Link, read)
        // A forge kind whose item was not recognised reads with its target alone.
        yield* assertRoundTrip(Link, { kind: "issue", target: "https://bugs.test/42" })
      })
    )

    it.effect("reads a written link's forge item from its target, never from the writer", () =>
      Effect.gen(function* () {
        const decode = Schema.decodeUnknownEffect(LinkInput)
        assert.deepStrictEqual(
          yield* decode({
            kind: "pull-request",
            target: "https://gitea.test/team/app/pulls/12",
            forge: { provider: "github", repo: "evil/repo", number: 1 }
          }),
          {
            kind: "pull-request",
            target: "https://gitea.test/team/app/pulls/12",
            forge: { provider: "gitea", repo: "team/app", number: 12 }
          }
        )
        // With no kind, as an older client or agent writes: a url or a path.
        assert.deepStrictEqual(
          yield* decode({ target: "https://github.com/a/b/issues/3", label: "bug" }),
          { kind: "url", target: "https://github.com/a/b/issues/3", label: "bug" }
        )
        assert.deepStrictEqual(yield* decode({ target: "src/main.ts" }), {
          kind: "path",
          target: "src/main.ts"
        })
        // A kind given is kept, even where the target says another.
        assert.deepStrictEqual(
          yield* decode({ kind: "issue", target: "https://github.com/a/b/pull/3" }),
          { kind: "issue", target: "https://github.com/a/b/pull/3" }
        )
        // A kind from a later version is kept as it is.
        assert.deepStrictEqual(yield* decode({ kind: "dataset", target: "s3://bucket/x" }), {
          kind: "dataset",
          target: "s3://bucket/x"
        })
        assert.deepStrictEqual(yield* decode({ kind: "workstream", target: wsId }), {
          kind: "workstream",
          target: wsId
        })
        const link = makeLink({ target: "https://github.com/a/b/commit/ABCDEF1234" })
        yield* assertRoundTrip(LinkInput, link)
        assert.deepStrictEqual(yield* Schema.encodeEffect(LinkInput)(link), {
          kind: "commit",
          target: "https://github.com/a/b/commit/ABCDEF1234"
        })
      })
    )

    it.effect("refuses a target that does not fit its kind", () =>
      Effect.gen(function* () {
        for (const link of [
          { kind: "url", target: "docs/x.md" },
          { kind: "pull-request", target: "a/b#3" },
          { kind: "commit", target: "abcdef1" },
          { kind: "workstream", target: "not-an-id" },
          { kind: "entry", target: wsId.toUpperCase() },
          { target: "" },
          { target: "x".repeat(2049) },
          { kind: "k".repeat(101), target: "x" }
        ]) {
          yield* assertRejected(LinkInput, link)
        }
        yield* assertRejected(Link, {
          kind: "commit",
          target: "https://github.com/a/b/commit/abc",
          forge: { provider: "github", repo: "a/b", sha: "ABC" }
        })
      })
    )

    it("makes a link, recognising its target unless a kind is given", () => {
      assert.deepStrictEqual(makeLink({ target: "https://github.com/a/b/pull/7", label: "x" }), {
        kind: "pull-request",
        target: "https://github.com/a/b/pull/7",
        label: "x",
        forge: { provider: "github", repo: "a/b", number: 7 }
      })
      assert.deepStrictEqual(makeLink({ target: "https://example.test" }), {
        kind: "url",
        target: "https://example.test"
      })
      assert.deepStrictEqual(makeLink({ target: wsId, kind: "workstream" }), {
        kind: "workstream",
        target: wsId
      })
      assert.deepStrictEqual(makeLink({ target: "https://github.com/a/b/pull/7", kind: "url" }), {
        kind: "url",
        target: "https://github.com/a/b/pull/7"
      })
    })
  })

  it.effect("reads checks openly and takes writes only in the checker input", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(Entry, { ...entry, body: check })
      yield* assertRoundTrip(CheckEntryInput, check)
      const { checkedTurn: _, ...rest } = check
      const reportCheck = { ...rest, reportId: entryId }
      yield* assertRejected(CheckEntryInput, reportCheck)
      yield* assertRejected(Entry, { ...entry, body: reportCheck })
      yield* assertRoundTrip(CheckEntryInput, { ...check, results: [], undeclared: "" })
      yield* assertRejected(PersonEntryInput, check)
      yield* assertRejected(AgentEntryInput, check)
      const fromLater = {
        ...check,
        results: [{ ...check.results[0], result: "inconclusive" }]
      }
      yield* assertRoundTrip(Entry, { ...entry, body: fromLater })
      yield* assertRejected(CheckEntryInput, fromLater)
      const futureEntry = {
        ...entry,
        body: { ...check, evidence: "A field added by a later Coordinator." }
      }
      const withExtra = yield* Schema.decodeEffect(Entry)(futureEntry)
      assert.deepStrictEqual(withExtra.body, check)

      // Exercise the same fallback used by Coordinator 0.3 readers on a
      // check emitted by the new schema.
      const OlderEntry = Schema.Struct({
        ...Entry.fields,
        body: unknownType(["note", "report", "decision", "review"])
      })
      const encoded = yield* Schema.encodeEffect(Entry)({ ...entry, body: check })
      const older = yield* Schema.decodeEffect(OlderEntry)(encoded)
      assert.deepStrictEqual(older.body, { type: "unknown", raw: check })
    })
  )

  it.effect("reads stale verdicts openly, from a check that has them, and writes known ones", () =>
    Effect.gen(function* () {
      const verdicts = {
        ...check,
        results: [],
        stale: [
          { decisionId: entryId, verdict: "upended", reason: "The store moved to Postgres." },
          { decisionId: otherId, verdict: "holds", reason: "A rename only." }
        ]
      } as const
      yield* assertRoundTrip(Entry, { ...entry, body: verdicts })
      yield* assertRoundTrip(CheckEntryInput, verdicts)
      // A check from before verdicts has none, and is read as it was.
      yield* assertRoundTrip(CheckEntryInput, check)
      const later = { ...verdicts, stale: [{ ...verdicts.stale[0], verdict: "unclear" }] }
      yield* assertRoundTrip(Entry, { ...entry, body: later })
      yield* assertRejected(CheckEntryInput, later)
      for (const stale of [
        [verdicts.stale[0], verdicts.stale[0]],
        [{ ...verdicts.stale[0], reason: "" }],
        [{ ...verdicts.stale[0], reason: "x".repeat(501) }]
      ]) {
        yield* assertRejected(CheckEntryInput, { ...verdicts, stale })
        yield* assertRejected(Entry, { ...entry, body: { ...verdicts, stale } })
      }
    })
  )

  it.effect("reads evidence and pointers openly and writes them only through their inputs", () =>
    Effect.gen(function* () {
      const byManager = { ...entry, author: { type: "agent", name: "Claude" } } as const
      yield* assertRoundTrip(Entry, { ...byManager, body: evidence })
      yield* assertRoundTrip(EvidenceEntryInput, evidence)
      yield* assertRoundTrip(Entry, { ...byManager, body: pointer })
      const { forge: _, ...written } = pointer.link
      const decoded = yield* Schema.decodeUnknownEffect(PointerEntryInput)({
        ...pointer,
        link: written
      })
      // The forge item is read from the address, as any link's is, and a
      // writer may leave it out.
      assert.deepStrictEqual(decoded, pointer)
      yield* Schema.encodeEffect(PointerEntryInput)({ ...pointer, link: written })
      // At a host only the Coordinator can tell is a Jira site: it reads the item.
      const added = {
        ...pointer,
        action: "issue_opened",
        link: { kind: "issue", target: "https://jira.example.test/browse/OPS-12" }
      } as const
      assert.deepStrictEqual(yield* Schema.decodeEffect(PointerEntryInput)(added), added)
      yield* assertRejected(PointerEntryInput, {
        ...added,
        link: { kind: "issue", target: "https://jira.example.test/about" }
      })
      for (const input of [PersonEntryInput, AgentEntryInput, CheckEntryInput]) {
        yield* assertRejected(input, evidence)
        yield* assertRejected(input, { ...pointer, link: written })
      }
      // A later version's file change, test result and action are kept.
      const later = {
        ...evidence,
        files: [{ ...evidence.files[0], status: "unmerged" }],
        tests: [{ ...evidence.tests[0], result: "skipped" }]
      }
      yield* assertRoundTrip(Entry, { ...byManager, body: later })
      yield* assertRejected(EvidenceEntryInput, later)
      const merged = { ...pointer, action: "approved" }
      yield* assertRoundTrip(Entry, { ...byManager, body: merged })
      yield* assertRejected(PointerEntryInput, { ...merged, link: written })
    })
  )

  // workflows 0010: a kind of its own, which a client from before workflows skips.
  it.effect("reads what a workflow's run wrote outside, and writes it to an item only", () =>
    Effect.gen(function* () {
      const run = {
        managerId: ManagerId.make("0f".repeat(16)),
        runId: WorkflowRunId.make("event:01a27717-87aa-7000-8000-000000000001"),
        stepId: "reply",
        iteration: 0
      }
      const { link } = pointer
      const body = {
        type: "workflow_pointer",
        workflow: {
          id: WorkflowId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0f"),
          name: "Answer comments",
          version: 3
        },
        run,
        link
      } as const
      const byWorkflow = {
        ...entry,
        author: { type: "workflow", name: "Answer comments" }
      } as const
      const { forge: _, ...written } = link
      for (const action of [
        { type: "commented" },
        { type: "labels_changed", added: ["answered"], removed: [] },
        { type: "closed" },
        { type: "reopened" },
        { type: "transitioned", status: "In Review" }
      ] as const) {
        yield* assertRoundTrip(Entry, { ...byWorkflow, body: { ...body, action } })
        yield* assertRoundTrip(OutlinedEntry, { ...byWorkflow, body: { ...body, action } })
        yield* assertRoundTrip(WorkflowPointerInput, { run, action, link })
      }
      const later = { ...body, action: { type: "merged", by: "squash" } }
      const read = yield* Schema.decodeUnknownEffect(Entry)({ ...byWorkflow, body: later })
      assert.deepNestedInclude(read, { "body.action.type": "unknown" })
      yield* assertRejected(WorkflowPointerInput, { run, action: later.action, link: written })
      yield* assertRejected(WorkflowPointerInput, {
        run,
        action: { type: "commented" },
        link: { kind: "commit", target: `https://github.com/a/b/commit/${"c".repeat(40)}` }
      })
      for (const input of [PersonEntryInput, AgentEntryInput, PointerEntryInput]) {
        yield* assertRejected(input, { ...body, action: { type: "commented" }, link: written })
      }
    })
  )

  // evidence-pointers-jira 0017: agents read evidence without its patch.
  it.effect("outlines evidence for agents, without its patch and hunks", () =>
    Effect.gen(function* () {
      const byManager = { ...entry, author: { type: "agent", name: "Claude" } } as const
      const read = yield* Schema.decodeUnknownEffect(Entry)({ ...byManager, body: evidence })
      const outlined = outlineEntry(read)
      const { diff: _diff, files, ...kept } = evidence
      assert.deepStrictEqual(outlined, {
        ...byManager,
        body: { ...kept, files: files.map(({ hunks: _hunks, ...file }) => file) }
      })
      yield* assertRoundTrip(OutlinedEntry, outlined)
      // Any other entry is as it is.
      for (const body of [decision, check, pointer, { type: "finding", detail: {} }]) {
        const other = yield* Schema.decodeUnknownEffect(Entry)({ ...byManager, body })
        assert.deepStrictEqual(outlineEntry(other), other)
        yield* assertRoundTrip(OutlinedEntry, other)
      }
    })
  )

  it.effect("takes a pointer only to a forge item of a kind its action is taken on", () =>
    Effect.gen(function* () {
      const issue = "https://git.example.com/a/b/issues/4"
      const commit = `https://github.com/a/b/commit/${"c".repeat(40)}`
      const pull = "https://github.com/a/b/pull/2"
      for (const [action, kind, target] of [
        ["issue_opened", "issue", issue],
        ["pushed", "commit", commit],
        ["commented", "issue", issue],
        ["commented", "commit", commit],
        ["merged", "pull-request", pull]
      ] as const) {
        const { link } = yield* writePointer(action, kind, target)
        assert.isDefined(link.forge)
      }
      for (const [action, kind, target] of [
        ["pull_request_opened", "issue", issue],
        ["merged", "commit", commit],
        ["pushed", "pull-request", pull],
        // Not an item the Coordinator recognises, whatever the kind says.
        ["pull_request_opened", "pull-request", "https://github.com/a/b/pulls"],
        ["commented", "url", "https://example.com/"],
        ["commented", undefined, issue]
      ] as const) {
        yield* Effect.flip(writePointer(action, kind, target))
      }
    })
  )

  it.effect("bounds evidence everywhere and keeps its references distinct", () =>
    Effect.gen(function* () {
      const file = evidence.files[0]
      const hunk = file.hunks[0]
      const hunks = (count: number) => Array.from({ length: count }, () => hunk)
      yield* assertRoundTrip(EvidenceEntryInput, {
        ...evidence,
        files: many(20, { ...file, hunks: hunks(maxEvidenceFileHunks) }),
        diff: "x".repeat(maxEvidenceDiffLength),
        cut: true
      })
      // The turn's own decisions or late ones, as long as there is one.
      yield* assertRoundTrip(EvidenceEntryInput, { ...evidence, lateDecisions: [] })
      yield* assertRoundTrip(EvidenceEntryInput, { ...evidence, decisions: [] })
      yield* assertRoundTrip(EvidenceEntryInput, {
        ...evidence,
        decisions: entryIds(0, 100),
        lateDecisions: entryIds(100, 100)
      })
      for (const body of [
        { ...evidence, decisions: [], lateDecisions: [] },
        { ...evidence, decisions: [otherId, otherId] },
        { ...evidence, lateDecisions: [otherId] },
        // At most 100 in each list: a turn with more gets no evidence.
        { ...evidence, decisions: entryIds(0, 101) },
        { ...evidence, lateDecisions: entryIds(0, 101) },
        { ...evidence, turn: { id: sessionId, turn: 0 } },
        { ...evidence, project: "not-a-project" },
        { ...evidence, commits: [{ sha: "abc1234", subject: "Short sha" }] },
        { ...evidence, commits: many(101, evidence.commits[0]) },
        { ...evidence, files: many(maxEvidenceFiles + 1, file) },
        { ...evidence, files: [{ ...file, path: "x".repeat(maxEvidencePathLength + 1) }] },
        { ...evidence, files: [{ ...file, path: "" }] },
        { ...evidence, files: [{ ...file, hunks: hunks(maxEvidenceFileHunks + 1) }] },
        // 2,000 hunks in all.
        { ...evidence, files: many(21, { ...file, hunks: hunks(maxEvidenceFileHunks) }) },
        { ...evidence, files: [{ ...file, added: -1 }] },
        { ...evidence, diff: "x".repeat(maxEvidenceDiffLength + 1) },
        { ...evidence, diff: "\u0000" },
        { ...evidence, tests: [{ ...evidence.tests[0], command: "" }] },
        { ...evidence, tests: many(101, evidence.tests[0]) },
        { ...evidence, span: { fromCursor: 5, toCursor: 4 } }
      ]) {
        yield* assertRejected(EvidenceEntryInput, body)
        yield* assertRejected(Entry, { ...entry, body })
      }
    })
  )

  it.effect("bounds check text and requires distinct decision references", () =>
    Effect.gen(function* () {
      for (const body of [
        { ...check, checkedTurn: { id: sessionId, turn: 0 } },
        { ...check, results: [check.results[0], check.results[0]] },
        {
          ...check,
          results: Array.from({ length: 101 }, (_, n) => ({
            ...check.results[0],
            decisionId: EntryId.make(`01a27717-87aa-7000-8000-${String(n).padStart(12, "0")}`)
          }))
        },
        ...["", "x".repeat(501), "\u0000", "\uD83D"].map((reason) => ({
          ...check,
          results: [{ ...check.results[0], reason }]
        })),
        { ...check, undeclared: "x".repeat(100_001) }
      ]) {
        yield* assertRejected(CheckEntryInput, body)
        yield* assertRejected(Entry, { ...entry, body })
      }
    })
  )
})
