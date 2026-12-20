import { assert, layer } from "@effect/vitest"
import {
  type AgentEntryInput,
  type Change,
  type CheckEntryInput,
  deriveDecisionStates,
  EntryId,
  type PersonEntryInput,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Layer, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { runMigrations } from "./migrations.ts"
import { dialects } from "./test/Dialects.ts"
import { newSessionId, storesOn } from "./test/TestStores.ts"
import { type Idempotency, WorkstreamStore } from "./WorkstreamStore.ts"

const engineer = { type: "person", name: "Ada" } as const

let keys = 0
const fresh = (): Idempotency => ({ scope: { client: true }, key: `key-${++keys}` })

const note = (text: string) => ({ type: "note", text }) as const

const decision = (
  options: { readonly supersedes?: ReadonlyArray<EntryId>; readonly needsReview?: boolean } = {}
) =>
  ({
    type: "decision",
    choice: "Use SQLite.",
    optionsRejected: "- PGlite",
    rationale: "Everywhere.",
    authority: "own-call",
    needsReview: options.needsReview ?? true,
    supersedes: options.supersedes ?? [],
    links: []
  }) as const

const review = (verdict: "approve" | "dispute", ...targets: [EntryId, ...Array<EntryId>]) =>
  ({ type: "review", verdict, targets, text: "" }) as const

/** Every change in the log, with its cursor. */
const allChanges = Effect.gen(function* () {
  const log = yield* ChangeLog
  const page = yield* log.readPage({ limit: 1000 })
  return page
})

const changeTypes = (changes: ReadonlyArray<{ readonly change: Change }>) =>
  changes.map(({ change }) => change.type)

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true })(name, (it) => {
    it.effect("creates and edits workstreams, each change in the log with no gap", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        yield* TestClock.adjust(1_700_000_000_000)
        const created = yield* store.createWorkstream(fresh(), { title: "Core" })
        assert.strictEqual(created.cursor, 1)
        assert.deepInclude(created.workstream, {
          title: "Core",
          brief: "",
          stage: "backlog",
          links: [],
          createdAt: 1_700_000_000_000
        })
        yield* TestClock.adjust(5)
        const edited = yield* store.updateWorkstream(fresh(), {
          workstreamId: created.workstream.id,
          stage: "done",
          links: [
            { kind: "path", target: "docs/x.md", label: "x" },
            {
              kind: "pull-request",
              target: "https://github.com/a/b/pull/3",
              forge: { provider: "github", repo: "a/b", number: 3 }
            }
          ]
        })
        assert.strictEqual(edited.cursor, 2)
        assert.deepStrictEqual(edited.workstream, {
          ...created.workstream,
          stage: "done",
          links: [
            { kind: "path", target: "docs/x.md", label: "x" },
            {
              kind: "pull-request",
              target: "https://github.com/a/b/pull/3",
              forge: { provider: "github", repo: "a/b", number: 3 }
            }
          ],
          updatedAt: 1_700_000_000_005
        })
        const second = yield* store.createWorkstream(fresh(), {
          title: "Later",
          brief: "# Brief",
          stage: "active"
        })
        assert.deepStrictEqual(yield* store.listWorkstreams, [edited.workstream, second.workstream])

        const page = yield* allChanges
        assert.strictEqual(page.headCursor, 3)
        assert.deepStrictEqual(
          page.changes.map(({ cursor }) => cursor),
          [1, 2, 3]
        )
        assert.deepStrictEqual(page.changes[1]?.change, {
          type: "workstream",
          workstream: edited.workstream
        })
        const missing = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
        const error = yield* store
          .updateWorkstream(fresh(), { workstreamId: missing, title: "x" })
          .pipe(Effect.flip)
        assert.strictEqual(error._tag, "WorkstreamNotFound")
        assert.strictEqual((yield* allChanges).headCursor, 3)
      })
    )

    // 0026: no migration rewrites them; entries and changes cannot be rewritten.
    it.effect("reads links stored before links had a kind as a url or a path", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const sql = yield* SqlClient.SqlClient
        const { workstream } = yield* store.createWorkstream(fresh(), { title: "Old" })
        const old = JSON.stringify([
          { target: "https://github.com/a/b/pull/3", label: "PR" },
          { target: "docs/a.md" }
        ])
        yield* sql`UPDATE workstreams SET links_json = ${old} WHERE id = ${workstream.id}`
        assert.deepStrictEqual((yield* store.getWorkstream(workstream.id)).workstream.links, [
          { kind: "url", target: "https://github.com/a/b/pull/3", label: "PR" },
          { kind: "path", target: "docs/a.md" }
        ])
      })
    )

    it.effect("answers a retry as the first call did, and writes nothing for it", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const key = fresh()
        const first = yield* store.createWorkstream(key, { title: "Once" })
        const again = yield* store.createWorkstream(key, { title: "Different" })
        assert.deepStrictEqual(again, first)
        assert.strictEqual((yield* store.listWorkstreams).length, 1)

        // Answered even when the call would now fail, or answer otherwise.
        const id = first.workstream.id
        const entryKey = fresh()
        const written = yield* store.writeEntry(entryKey, {
          workstreamId: id,
          author: engineer,
          body: note("Hello")
        })
        assert.deepStrictEqual(
          yield* store.writeEntry(entryKey, {
            workstreamId: id,
            author: engineer,
            body: note("Hi")
          }),
          written
        )
        assert.strictEqual((yield* store.listEntries(id)).length, 1)

        const reused = yield* store
          .updateWorkstream(key, { workstreamId: id, title: "x" })
          .pipe(Effect.flip)
        assert.deepInclude(reused, {
          _tag: "IdempotencyKeyReused",
          operation: "CreateWorkstream"
        })
        assert.strictEqual((yield* allChanges).headCursor, 2)

        // A session's keys are its own: the same key is new there.
        const sessionId = newSessionId()
        const started = yield* store.createSessionWorkstream(key.key, sessionId, { title: "S" })
        assert.notStrictEqual(started.workstream.id, id)
        const other = yield* store.createSessionWorkstream(key.key, newSessionId(), { title: "T" })
        assert.notStrictEqual(other.workstream.id, started.workstream.id)
      })
    )

    it.effect("appends entries in log order, as they were written, never changed", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const { workstream } = yield* store.createWorkstream(fresh(), { title: "W" })
        const bodies: ReadonlyArray<PersonEntryInput> = [note("**one**"), decision()]
        const written = []
        for (const body of bodies) {
          written.push(
            yield* store.writeEntry(fresh(), {
              workstreamId: workstream.id,
              author: engineer,
              body
            })
          )
        }
        const entries = yield* store.listEntries(workstream.id)
        assert.deepStrictEqual(
          entries,
          written.map(({ entry }) => entry)
        )
        assert.deepStrictEqual(entries[0]?.author, engineer)
        assert.isUndefined(entries[0]?.session)
        const page = yield* allChanges
        assert.deepStrictEqual(changeTypes(page.changes), ["workstream", "entry", "entry"])
        assert.deepStrictEqual(page.changes[2]?.change, { type: "entry", entry: entries[1]! })
        assert.deepStrictEqual(
          written.map(({ cursor }) => cursor),
          [2, 3]
        )
      })
    )

    it.effect("takes only decisions of the same workstream as targets and supersedes", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const a = (yield* store.createWorkstream(fresh(), { title: "A" })).workstream.id
        const b = (yield* store.createWorkstream(fresh(), { title: "B" })).workstream.id
        const write = (workstreamId: WorkstreamId, body: PersonEntryInput) =>
          store.writeEntry(fresh(), { workstreamId, author: engineer, body })
        const aNote = (yield* write(a, note("n"))).entry.id
        const aDecision = (yield* write(a, decision())).entry.id
        const bDecision = (yield* write(b, decision())).entry.id
        const missing = "01a27717-87aa-7000-8000-00000000ffff" as EntryId
        const head = (yield* allChanges).headCursor
        for (const [body, entryId, problem] of [
          [review("approve", aDecision, missing), missing, "missing"],
          [review("dispute", aNote), aNote, "not_a_decision"],
          [review("approve", bDecision), bDecision, "other_workstream"],
          [decision({ supersedes: [aNote] }), aNote, "not_a_decision"],
          [decision({ supersedes: [bDecision] }), bDecision, "other_workstream"]
        ] as const) {
          const error = yield* write(a, body).pipe(Effect.flip)
          assert.deepInclude(error, { _tag: "InvalidDecisionReference", entryId, problem })
        }
        assert.strictEqual((yield* allChanges).headCursor, head)
        yield* write(a, review("approve", aDecision))
      })
    )

    it.effect(
      "refuses a review that a person's later review of its targets overtook, after its key",
      () =>
        Effect.gen(function* () {
          const store = yield* WorkstreamStore
          const workstreamId = (yield* store.createWorkstream(fresh(), { title: "A" })).workstream
            .id
          const write = (idempotency: Idempotency, body: PersonEntryInput, seenThrough?: number) =>
            store.writeEntry(idempotency, {
              workstreamId,
              author: engineer,
              body,
              ...(seenThrough === undefined ? {} : { seenThrough })
            })
          const first = (yield* write(fresh(), decision())).entry.id
          const second = (yield* write(fresh(), decision())).entry.id
          const seen = (yield* allChanges).headCursor
          // An approval from another client, identical to the engineer's, then a dispute.
          yield* write(fresh(), review("approve", first))
          const { cursor: head } = yield* write(fresh(), review("dispute", first))
          const conflict = yield* write(fresh(), review("approve", first, second), seen).pipe(
            Effect.flip
          )
          assert.deepInclude(conflict, { _tag: "ReviewConflict", decisionIds: [first] })
          assert.strictEqual((yield* allChanges).headCursor, head)
          // A review at the supplied cursor is already visible to the client.
          const atBoundary = yield* write(fresh(), review("approve", first), head)
          assert.isAbove(atBoundary.cursor, head)
          yield* write(fresh(), review("approve", second), head)
          const beforeAgent = (yield* allChanges).headCursor
          const agentWrote = yield* store.writeEntry(fresh(), {
            workstreamId,
            author: { type: "agent", name: "Codex" },
            body: review("dispute", second)
          })
          const afterAgent = yield* write(fresh(), review("approve", second), beforeAgent)
          assert.isAbove(afterAgent.cursor, agentWrote.cursor)
          yield* write(fresh(), review("approve", first))
          // A write already made answers with its receipt, whatever came since.
          const key = fresh()
          const landed = yield* write(
            key,
            review("approve", second),
            (yield* allChanges).headCursor
          )
          yield* write(fresh(), review("dispute", second))
          const retried = yield* write(key, review("approve", second), 1)
          assert.deepStrictEqual(retried, landed)
        })
    )

    it.effect("derives each decision's status from the entries it lists", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const sessionId = newSessionId()
        const { workstream } = yield* store.createSessionWorkstream("k", sessionId, { title: "W" })
        const byAgent = (body: AgentEntryInput, key: string) =>
          store.writeSessionEntry(key, {
            session: { id: sessionId, turn: 1 },
            agent: "claude",
            workstreamId: workstream.id,
            body
          })
        const first = (yield* byAgent(decision(), "d1")).entry.id
        const second = (yield* byAgent(decision(), "d2")).entry.id
        const disputed = yield* store.writeEntry(fresh(), {
          workstreamId: workstream.id,
          author: engineer,
          body: review("dispute", first, second)
        })
        yield* store.writeEntry(fresh(), {
          workstreamId: workstream.id,
          author: engineer,
          body: review("approve", second)
        })
        const replacement = (yield* byAgent(decision({ supersedes: [first] }), "d3")).entry.id
        const states = deriveDecisionStates(yield* store.listEntries(workstream.id))
        assert.deepStrictEqual(states.get(first), {
          status: "superseded",
          supersededBy: [replacement],
          reviewedBy: [disputed.entry.id],
          needsReview: false,
          reviewReasons: []
        })
        assert.strictEqual(states.get(second)?.status, "approved")
        assert.deepStrictEqual(states.get(replacement), {
          status: "declared",
          supersededBy: [],
          reviewedBy: [],
          needsReview: true,
          reviewReasons: [{ type: "agent_flag" }]
        })
      })
    )

    it.effect(
      "writes one check for its key and keeps the checker role across attachment changes",
      () =>
        Effect.gen(function* () {
          const store = yield* WorkstreamStore
          const reporter = newSessionId()
          const { workstream } = yield* store.createSessionWorkstream("start", reporter, {
            title: "W"
          })
          const workstreamId = workstream.id
          const other = (yield* store.createWorkstream(fresh(), { title: "Other" })).workstream.id
          const report = yield* store.writeSessionEntry("report", {
            session: { id: reporter, turn: 1 },
            agent: "Claude",
            workstreamId,
            body: { type: "report", text: "Done." }
          })
          const checker = newSessionId()
          const entry = {
            session: { id: checker, turn: 1 },
            agent: "Codex",
            workstreamId,
            body: {
              type: "check",
              reportId: report.entry.id,
              results: [],
              undeclared: "Found an undeclared dependency."
            }
          } as const

          const ordinary = yield* store
            .writeSessionCheck("check", { ...entry, session: { id: reporter, turn: 2 } })
            .pipe(Effect.flip)
          assert.deepInclude(ordinary, { _tag: "SessionNotChecker", sessionId: reporter })
          const failedDeclaration = yield* store
            .attachStartedSession("declare", reporter, workstreamId, "checker")
            .pipe(Effect.flip)
          assert.strictEqual(failedDeclaration._tag, "SessionAlreadyAttached")
          const stillOrdinary = yield* store
            .writeSessionCheck("check", { ...entry, session: { id: reporter, turn: 2 } })
            .pipe(Effect.flip)
          assert.strictEqual(stillOrdinary._tag, "SessionNotChecker")

          yield* store.attachStartedSession("start", checker, workstreamId, "checker")
          const forbidden = yield* store
            .writeSessionEntry("note", { ...entry, body: note("No.") })
            .pipe(Effect.flip)
          assert.deepInclude(forbidden, { _tag: "CheckerWriteForbidden", sessionId: checker })
          const head = (yield* allChanges).headCursor
          const written = yield* store.writeSessionCheck("check", entry)
          assert.strictEqual(written.cursor, head + 1)
          assert.deepInclude(written.entry, {
            author: { type: "agent", name: entry.agent },
            session: entry.session,
            body: entry.body
          })
          assert.deepStrictEqual(yield* store.listEntries(workstreamId), [
            report.entry,
            written.entry
          ])
          const changes = (yield* allChanges).changes.slice(head)
          assert.deepStrictEqual(
            changes.map(({ change }) => change),
            [{ type: "entry", entry: written.entry }]
          )

          const reused = yield* store
            .writeSessionEntry("check", { ...entry, body: note("No.") })
            .pipe(Effect.flip)
          assert.deepInclude(reused, {
            _tag: "IdempotencyKeyReused",
            operation: "WriteSessionCheck"
          })
          yield* store.attachSession(fresh(), checker, other)
          const moved = yield* store.writeSessionCheck("new", entry).pipe(Effect.flip)
          assert.deepInclude(moved, { _tag: "NotSessionWorkstream", current: other })
          yield* store.detachSession(fresh(), checker)
          const unattached = yield* store.writeSessionCheck("new", entry).pipe(Effect.flip)
          assert.deepInclude(unattached, { _tag: "SessionNotAttached", sessionId: checker })
          const create = yield* store
            .createSessionWorkstream("new", checker, { title: "No" })
            .pipe(Effect.flip)
          assert.deepInclude(create, { _tag: "CheckerWriteForbidden", sessionId: checker })
          const finalHead = (yield* allChanges).headCursor
          assert.deepStrictEqual(yield* store.writeSessionCheck("check", entry), written)
          assert.strictEqual((yield* allChanges).headCursor, finalHead)
        })
    )

    it.effect("checks every reference before writing and lets the same key retry a refusal", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const reporter = newSessionId()
        const checker = newSessionId()
        const { workstream } = yield* store.createSessionWorkstream("start", reporter, {
          title: "W"
        })
        const own = workstream.id
        const other = (yield* store.createWorkstream(fresh(), { title: "Other" })).workstream.id
        yield* store.attachStartedSession("start", checker, own, "checker")
        const writeReport = (key: string, workstreamId: WorkstreamId) =>
          store.writeSessionEntry(key, {
            session: { id: reporter, turn: 1 },
            agent: "Claude",
            workstreamId,
            body: { type: "report", text: "Done." }
          })
        const reportId = (yield* writeReport("own-report", own)).entry.id
        yield* store.attachSession(fresh(), reporter, other)
        const otherReport = (yield* writeReport("other-report", other)).entry.id
        const decide = (workstreamId: WorkstreamId) =>
          store.writeEntry(fresh(), { workstreamId, author: engineer, body: decision() })
        const ownDecision = (yield* decide(own)).entry.id
        const otherDecision = (yield* decide(other)).entry.id
        const missing = EntryId.make("01a27717-87aa-7011-8a18-a0168c7e899e")
        const check = (report: EntryId, decisions: ReadonlyArray<EntryId>) => {
          const body: CheckEntryInput = {
            type: "check",
            reportId: report,
            results: decisions.map((decisionId) => ({
              decisionId,
              result: "unsupported",
              reason: "Test did not run."
            })),
            undeclared: ""
          }
          return store.writeSessionCheck("check", {
            session: { id: checker, turn: 1 },
            agent: "Codex",
            workstreamId: own,
            body
          })
        }
        const head = (yield* allChanges).headCursor
        for (const [entryId, problem] of [
          [missing, "missing"],
          [ownDecision, "not_a_report"],
          [otherReport, "other_workstream"]
        ] as const) {
          const error = yield* check(entryId, [ownDecision]).pipe(Effect.flip)
          assert.deepInclude(error, { _tag: "InvalidReportReference", entryId, problem })
        }
        for (const [entryId, problem] of [
          [missing, "missing"],
          [reportId, "not_a_decision"],
          [otherDecision, "other_workstream"]
        ] as const) {
          const error = yield* check(reportId, [ownDecision, entryId]).pipe(Effect.flip)
          assert.deepInclude(error, { _tag: "InvalidDecisionReference", entryId, problem })
        }
        assert.strictEqual((yield* allChanges).headCursor, head)
        const written = yield* check(reportId, [ownDecision])
        const states = deriveDecisionStates(yield* store.listEntries(own))
        assert.deepInclude(states.get(ownDecision), {
          status: "approved",
          needsReview: true,
          reviewReasons: [{ type: "check", checkId: written.entry.id }]
        })
      })
    )

    it.effect("refuses new externally informed decisions without a source trust", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const sessionId = newSessionId()
        const { workstream } = yield* store.createSessionWorkstream("start", sessionId, {
          title: "W"
        })
        const body = { ...decision(), authority: "externally-informed" } as const
        const writePerson = (input: PersonEntryInput) =>
          store.writeEntry(fresh(), { workstreamId: workstream.id, body: input, author: engineer })
        const writeAgent = (input: AgentEntryInput) =>
          store.writeSessionEntry("decision", {
            workstreamId: workstream.id,
            body: input,
            session: { id: sessionId, turn: 1 },
            agent: "Claude"
          })
        const head = (yield* allChanges).headCursor
        for (const missing of [
          yield* Effect.flip(writePerson(body)),
          yield* Effect.flip(writeAgent(body))
        ]) {
          assert.deepInclude(missing, {
            _tag: "InvalidDecisionSourceTrust",
            message: "Say how far the source is trusted. “Unverified” is acceptable."
          })
        }
        const withTrust = { ...decision(), sourceTrust: "Vendor" }
        for (const unexpected of [
          yield* Effect.flip(writePerson(withTrust)),
          yield* Effect.flip(writeAgent(withTrust))
        ]) {
          assert.deepInclude(unexpected, {
            _tag: "InvalidDecisionSourceTrust",
            message: "Only an externally informed decision has a source trust"
          })
        }
        assert.strictEqual((yield* allChanges).headCursor, head)
        const unverified = { ...body, sourceTrust: "Unverified" }
        assert.deepStrictEqual((yield* writePerson(unverified)).entry.body, unverified)
        assert.deepStrictEqual((yield* writeAgent(unverified)).entry.body, unverified)
      })
    )

    it.effect("checks a turn without a report and refuses references outside it", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const reporter = newSessionId()
        const checker = newSessionId()
        const { workstream } = yield* store.createSessionWorkstream("start", reporter, {
          title: "W"
        })
        const { id: workstreamId } = workstream
        yield* store.attachStartedSession("start", checker, workstreamId, "checker")
        const write = (turn: number) =>
          store.writeSessionEntry(String(turn), {
            session: { id: reporter, turn },
            agent: "Codex",
            workstreamId,
            body: decision()
          })
        const { entry: own } = yield* write(2)
        const { entry: later } = yield* write(3)
        const { entry: person } = yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: decision()
        })
        const check = (decisionId: EntryId) =>
          store.writeSessionCheck("check", {
            session: { id: checker, turn: 1 },
            workstreamId,
            agent: "Claude",
            body: {
              type: "check",
              checkedTurn: { id: reporter, turn: 2 },
              results: [{ decisionId, result: "unsupported", reason: "No evidence." }],
              undeclared: ""
            }
          })
        for (const { id: entryId } of [later, person]) {
          assert.deepInclude(yield* Effect.flip(check(entryId)), {
            _tag: "InvalidDecisionReference",
            entryId,
            problem: "outside_checked_turn"
          })
        }
        assert.deepInclude((yield* check(own.id)).entry.body, {
          type: "check",
          checkedTurn: { id: reporter, turn: 2 }
        })
      })
    )

    it.effect("lets an agent write only to its session's workstream", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const sessionId = newSessionId()
        const other = (yield* store.createWorkstream(fresh(), { title: "Other" })).workstream.id
        const write = (workstreamId: WorkstreamId, key: string) =>
          store.writeSessionEntry(key, {
            session: { id: sessionId, turn: 4 },
            agent: "codex",
            workstreamId,
            body: { type: "report", text: "Done." }
          })

        const unattached = yield* write(other, "a").pipe(Effect.flip)
        assert.deepInclude(unattached, { _tag: "SessionNotAttached", sessionId })

        const started = yield* store.createSessionWorkstream("b", sessionId, { title: "Mine" })
        const own = started.workstream.id
        const elsewhere = yield* write(other, "c").pipe(Effect.flip)
        assert.deepInclude(elsewhere, {
          _tag: "NotSessionWorkstream",
          sessionId,
          workstreamId: other,
          current: own
        })

        const written = yield* write(own, "d")
        assert.deepStrictEqual(written.entry.author, { type: "agent", name: "codex" })
        assert.deepStrictEqual(written.entry.session, { id: sessionId, turn: 4 })
        assert.deepStrictEqual(yield* store.listEntries(other), [])

        // No second workstream for it, and no attaching it elsewhere.
        const again = yield* store
          .createSessionWorkstream("e", sessionId, { title: "Again" })
          .pipe(Effect.flip)
        assert.deepInclude(again, {
          _tag: "SessionAlreadyAttached",
          sessionId,
          workstreamId: own
        })
        const moved = yield* store.attachStartedSession("f", sessionId, other).pipe(Effect.flip)
        assert.deepInclude(moved, { _tag: "SessionAlreadyAttached", workstreamId: own })

        // Moved by the engineer, it writes to where it is now. A retry of a
        // write made before the move is answered as it was.
        yield* store.attachSession(fresh(), sessionId, other)
        assert.deepStrictEqual(yield* write(own, "d"), written)
        const stale = yield* write(own, "g").pipe(Effect.flip)
        assert.deepInclude(stale, { _tag: "NotSessionWorkstream", current: other })
        yield* write(other, "h")
      })
    )

    it.effect("makes a workstream active when a session starts in it, and only then", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        for (const stage of ["backlog", "done"] as const) {
          const { workstream } = yield* store.createWorkstream(fresh(), { title: stage, stage })
          const sessionId = newSessionId()
          yield* TestClock.adjust(10)
          const started = yield* store.attachStartedSession(
            `start-${stage}`,
            sessionId,
            workstream.id
          )
          assert.strictEqual(started.workstream.stage, "active")
          assert.deepStrictEqual(started.attachment, {
            sessionId,
            workstreamId: workstream.id,
            attachedAt: started.workstream.updatedAt
          })
          const { workstream: read } = yield* store.getWorkstream(workstream.id)
          assert.deepStrictEqual(read, started.workstream)
          const page = yield* allChanges
          assert.deepStrictEqual(changeTypes(page.changes.slice(-2)), [
            "session_attached",
            "workstream"
          ])
          assert.strictEqual(started.cursor, page.headCursor)
        }

        // The engineer attaching a session leaves the stage as it is.
        const { workstream } = yield* store.createWorkstream(fresh(), { title: "Later" })
        yield* store.attachSession(fresh(), newSessionId(), workstream.id)
        assert.strictEqual((yield* store.getWorkstream(workstream.id)).workstream.stage, "backlog")

        // An agent's new workstream is active, with its session in it.
        const sessionId = newSessionId()
        const created = yield* store.createSessionWorkstream("new", sessionId, { title: "New" })
        assert.strictEqual(created.workstream.stage, "active")
        assert.deepStrictEqual(yield* store.findSessionWorkstream(sessionId), created.workstream)
      })
    )

    it.effect("attaches, moves and detaches a session, in one workstream at a time", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const a = (yield* store.createWorkstream(fresh(), { title: "A" })).workstream
        const b = (yield* store.createWorkstream(fresh(), { title: "B" })).workstream
        const sessionId = newSessionId()
        assert.isNull(yield* store.findSessionWorkstream(sessionId))

        const attached = yield* store.attachSession(fresh(), sessionId, a.id)
        // Already there: nothing changes, and it answers with that cursor.
        assert.deepStrictEqual(yield* store.attachSession(fresh(), sessionId, a.id), attached)
        assert.strictEqual((yield* allChanges).headCursor, attached.cursor)

        yield* TestClock.adjust(7)
        const moved = yield* store.attachSession(fresh(), sessionId, b.id)
        assert.deepStrictEqual(yield* store.findSessionWorkstream(sessionId), b)
        assert.deepStrictEqual((yield* store.getWorkstream(a.id)).sessions, [])
        assert.deepStrictEqual((yield* store.getWorkstream(b.id)).sessions, [moved.attachment])
        const { changes } = yield* allChanges
        assert.deepStrictEqual(changes.at(-1)?.change, {
          type: "session_attached",
          attachment: moved.attachment,
          movedFrom: a.id
        })

        const detached = yield* store.detachSession(fresh(), sessionId)
        assert.deepStrictEqual((yield* allChanges).changes.at(-1), {
          cursor: detached.cursor,
          timestamp: 7,
          change: { type: "session_detached", sessionId, workstreamId: b.id }
        })
        assert.isNull(yield* store.findSessionWorkstream(sessionId))
        // Kept, so that its agent can be told why it is in none (0028).
        assert.strictEqual(yield* store.lastDetachedAt(sessionId), 7)
        assert.isNull(yield* store.lastDetachedAt(newSessionId()))
        const again = yield* store.detachSession(fresh(), sessionId).pipe(Effect.flip)
        assert.deepInclude(again, { _tag: "SessionNotAttached", sessionId })

        const missing = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
        for (const call of [
          store.attachSession(fresh(), sessionId, missing),
          store.attachStartedSession("x", sessionId, missing)
        ]) {
          assert.strictEqual((yield* Effect.flip(call))._tag, "WorkstreamNotFound")
        }
      })
    )
  })
}

// How often the store wakes the feed, counted in place of a real feed.
let wakes = 0
const CountedFeed = Layer.succeed(ChangeFeed, {
  wake: Effect.sync(() => {
    wakes++
  }),
  subscribe: () => Stream.empty
})

for (const [name, client] of dialects) {
  const counted = WorkstreamStore.layer.pipe(
    Layer.provideMerge(CountedFeed),
    Layer.provideMerge(ChangeLog.layer),
    Layer.provideMerge(IdGenerator.layer),
    Layer.provideMerge(Layer.effectDiscard(runMigrations)),
    Layer.provideMerge(client)
  )
  layer(counted, { buildPerTest: true })(`${name}, waking the feed`, (it) => {
    it.effect("wakes the feed after each commit, a retry's too, and not after a rollback", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        wakes = 0
        const key = fresh()
        yield* store.createWorkstream(key, { title: "Once" })
        assert.strictEqual(wakes, 1)
        // Should the first call's wake have been lost, its retry wakes again.
        yield* store.createWorkstream(key, { title: "Once" })
        assert.strictEqual(wakes, 2)
        // A write that fails is rolled back, and wakes nobody.
        const missing = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
        yield* store
          .updateWorkstream(fresh(), { workstreamId: missing, title: "x" })
          .pipe(Effect.flip)
        assert.strictEqual(wakes, 2)
      })
    )
  })
}
