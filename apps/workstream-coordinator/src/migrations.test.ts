import { assert, layer } from "@effect/vitest"
import {
  Change,
  ChangeCursor,
  ChangeLogId,
  EnablementId,
  Entry,
  EntryId,
  EventId,
  ManagerId,
  SessionId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Layer, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { TestClock } from "effect/testing"
import { ChangeLog } from "./ChangeLog.ts"
import { EventStore } from "./EventStore.ts"
import { JiraSites } from "./JiraSites.ts"
import { runMigrations } from "./migrations.ts"
import { StoresLive } from "./Stores.ts"
import { dialects } from "./test/Dialects.ts"
import { managed, runMigrationsThrough, workflowDefinition } from "./test/TestStores.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

// The migrator's bookkeeping table: one row per applied migration.
const AppliedMigration = Schema.Struct({ migration_id: Schema.Int, name: Schema.String })

// A decision from before linked items, and a forge link as it was stored.
const earlierId = (n: number) => EntryId.make(`01a28c92-e3d4-75c9-ad5b-5d05d75f38${10 + n}`)
const forgeLink = (target: string) => ({
  kind: "pull-request",
  target,
  forge: { provider: "github", repo: "a/b", number: 1 }
})

const sessionAt = (n: number) => SessionId.make(`01a28d6d-51b4-7691-9683-4d6a4c07cf5${n}`)
const pullAt = (n: number) => `https://github.com/a/b/pull/${n}`
const issueUrl = (n: number) => `https://github.com/a/b/issues/${n}`
const issueLink = (target: string, forge: object) => ({ kind: "issue", target, forge })
// One address that names a Gitea's issue and a Jira's at once.
const eitherIssue = (host: string) => `https://${host}/team/app/issues/1?selectedIssue=OPS-4`

// The same migrations, on both of the Coordinator's dialects.
for (const [name, client] of dialects) {
  layer(client, { buildPerTest: true })(name, (it) => {
    it.effect("upgrades a Coordinator on migration 0001 and applies each migration once", () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* runMigrationsThrough(1), [[1, "workstreams"]])
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}')`
        assert.deepStrictEqual(yield* runMigrations, [
          [2, "session_detachments"],
          [3, "checker_sessions"],
          [4, "events"],
          [5, "entry_indexes"],
          [6, "workflows"],
          [7, "team_coordinator"]
        ])
        const applied = SqlSchema.findAll({
          Request: Schema.Void,
          Result: AppliedMigration,
          execute: () =>
            sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`
        })
        assert.deepStrictEqual(yield* applied(undefined), [
          { migration_id: 1, name: "workstreams" },
          { migration_id: 2, name: "session_detachments" },
          { migration_id: 3, name: "checker_sessions" },
          { migration_id: 4, name: "events" },
          { migration_id: 5, name: "entry_indexes" },
          { migration_id: 6, name: "workflows" },
          { migration_id: 7, name: "team_coordinator" }
        ])
        const cursors = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ cursor: Schema.Int }),
          execute: () => sql`SELECT cursor FROM changes`
        })(undefined)
        assert.deepStrictEqual(cursors, [{ cursor: 1 }])
        // Running again is a no-op.
        assert.deepStrictEqual(yield* runMigrations, [])
      })
    )

    it.effect("fills in each session's last detach from the change log", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(1)
        const sql = yield* SqlClient.SqlClient
        const change = (cursor: number, json: object) =>
          sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${cursor}, ${cursor * 10}, ${JSON.stringify(json)})`
        const [a, b] = [
          "01a28d6d-51b4-7691-9683-4d6a4c07cf35",
          "01a28d6d-51b4-7691-9683-4d6a4c07cf36"
        ]
        const w = "01a28c92-e3d4-75c9-ad5b-5d05d75f3805"
        yield* change(1, { type: "session_detached", sessionId: a, workstreamId: w })
        yield* change(2, { type: "something later" })
        yield* change(3, { type: "session_detached", sessionId: a, workstreamId: w })
        yield* change(4, { type: "session_detached", sessionId: b, workstreamId: w })
        yield* change(5, { type: "session_detached", sessionId: "not an id" })
        assert.deepStrictEqual(yield* runMigrations, [
          [2, "session_detachments"],
          [3, "checker_sessions"],
          [4, "events"],
          [5, "entry_indexes"],
          [6, "workflows"],
          [7, "team_coordinator"]
        ])
        const rows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ id: Schema.String, at: Schema.Number, cursor: Schema.Number }),
          execute: () =>
            sql`SELECT session_id AS id, detached_at AS at, cursor FROM session_detachments ORDER BY session_id`
        })(undefined)
        assert.deepStrictEqual(rows, [
          { id: a, at: 30, cursor: 3 },
          { id: b, at: 40, cursor: 4 }
        ])
      })
    )

    it.effect("has each agent session follow its decisions from before subscriptions", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(3)
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        const sessionId = SessionId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf35")
        const workstream = {
          id: workstreamId,
          title: "Before",
          brief: "",
          stage: "active",
          links: [],
          createdAt: 1,
          updatedAt: 1
        } as const
        const decision = (
          id: string,
          author: Entry["author"],
          session?: Entry["session"]
        ): Entry => ({
          id: EntryId.make(id),
          workstreamId,
          author,
          ...(session === undefined ? {} : { session }),
          createdAt: 2,
          body: {
            type: "decision",
            choice: "Keep it.",
            optionsRejected: "",
            rationale: "It works.",
            authority: "own-call",
            needsReview: false,
            supersedes: [],
            links: []
          }
        })
        const byAgent = decision(
          "01a28c92-e3d4-75c9-ad5b-5d05d75f3806",
          { type: "agent", name: "Codex" },
          { id: sessionId, turn: 1 }
        )
        const byPerson = decision("01a28c92-e3d4-75c9-ad5b-5d05d75f3807", {
          type: "person",
          name: "Ada"
        })
        const encodeChange = Schema.encodeEffect(Schema.fromJsonString(Change))
        const encodeEntry = Schema.encodeEffect(Schema.fromJsonString(Entry))
        yield* sql`
          INSERT INTO changes (cursor, created_at, change_json)
          VALUES (1, 1, ${yield* encodeChange({ type: "workstream", workstream })})
        `
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', '[]', 1, 1)
        `
        yield* sql`
          INSERT INTO changes (cursor, created_at, change_json) VALUES (2, 1, ${yield* encodeChange(
            {
              type: "session_attached",
              attachment: { sessionId, workstreamId, attachedAt: 1 }
            }
          )})
        `
        yield* sql`
          INSERT INTO session_attachments (session_id, workstream_id, attached_at, cursor)
          VALUES (${sessionId}, ${workstreamId}, 1, 2)
        `
        for (const [cursor, entry] of [
          [3, byAgent],
          [4, byPerson]
        ] as const) {
          yield* sql`
            INSERT INTO changes (cursor, created_at, change_json)
            VALUES (${cursor}, 2, ${yield* encodeChange({ type: "entry", entry })})
          `
          yield* sql`
            INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
            VALUES (${entry.id}, ${workstreamId}, 'decision', ${cursor}, ${yield* encodeEntry(entry)})
          `
        }
        yield* runMigrations

        const stores = yield* Layer.build(StoresLive.pipe(Layer.provide(JiraSites.layer)))
        yield* Effect.gen(function* () {
          const log = yield* ChangeLog
          const page = yield* log.readPage({ afterCursor: 4, limit: 10 })
          assert.deepStrictEqual(
            page.changes.map(({ change }) => change.type),
            ["subscription"]
          )
          const [backfilled] = page.changes
          const subscription =
            backfilled?.change.type === "subscription" ? backfilled.change.subscription : undefined
          assert.deepStrictEqual(subscription, {
            id: subscription!.id,
            subscriber: { type: "session", sessionId },
            target: { type: "decision", workstreamId, decisionId: byAgent.id },
            createdBy: { type: "agent", name: "Codex" },
            createdAt: 2
          })
          const store = yield* WorkstreamStore
          const disputed = yield* store.writeEntry(
            { scope: { client: true }, machine: null, key: "dispute" },
            {
              workstreamId,
              author: { type: "person", name: "Ada" },
              body: { type: "review", verdict: "dispute", targets: [byAgent.id], text: "" },
              tellAgent: true
            }
          )
          const after = yield* log.read({ afterCursor: 5, limit: 10 })
          assert.deepStrictEqual(
            after.map(({ change }) => change.type),
            ["entry", "event"]
          )
          assert.strictEqual(disputed.cursor, 7)
        }).pipe(Effect.provideContext(stores))
      })
    )

    it.effect("keeps the items each earlier decision links, and polls no superseded one", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(4)
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', '[]', 1, 1)
        `
        const decision = (
          n: number,
          links: ReadonlyArray<unknown>,
          supersedes: ReadonlyArray<EntryId> = []
        ) => ({
          id: earlierId(n),
          workstreamId,
          author: { type: "person", name: "Ada" },
          createdAt: 2,
          body: {
            type: "decision",
            choice: "Keep it.",
            optionsRejected: "",
            rationale: "It works.",
            authority: "own-call",
            needsReview: false,
            supersedes,
            links
          }
        })
        const rows = [
          decision(1, [forgeLink("https://github.com/a/b/pull/1")]),
          // Two addresses of one item, a plain address, and a link never
          // recognised, as an old one is read.
          decision(2, [
            forgeLink("https://github.com/a/b/pull/2#top"),
            forgeLink("https://GitHub.com/a/b/pull/2"),
            { kind: "url", target: "https://example.com/" },
            { target: "https://github.com/a/b/pull/9" }
          ]),
          decision(3, [forgeLink("https://github.com/a/b/issues/3")], [earlierId(1)]),
          // Names a decision only after it: superseded by nothing.
          decision(4, [], [earlierId(5)]),
          decision(5, [forgeLink("https://github.com/a/b/pull/5")])
        ]
        let cursor = 0
        for (const entry of rows) {
          cursor++
          yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${cursor}, 2, '{}')`
          yield* sql`
            INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
            VALUES (${entry.id}, ${workstreamId}, 'decision', ${cursor}, ${JSON.stringify(entry)})
          `
        }
        // One that cannot be read is passed over.
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (6, 2, '{}')`
        yield* sql`
          INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
          VALUES (${earlierId(6)}, ${workstreamId}, 'decision', 6, '{"broken":true}')
        `
        assert.deepStrictEqual(yield* runMigrations, [
          [5, "entry_indexes"],
          [6, "workflows"],
          [7, "team_coordinator"]
        ])

        const stores = yield* Layer.build(StoresLive.pipe(Layer.provide(JiraSites.layer)))
        const followed = yield* Effect.gen(function* () {
          return yield* (yield* EventStore).followedForgeItems
        }).pipe(Effect.provideContext(stores))
        assert.deepStrictEqual(followed.toSorted(), [
          "https://github.com/a/b/issues/3",
          "https://github.com/a/b/pull/2",
          "https://github.com/a/b/pull/5"
        ])
      })
    )

    it.effect("keeps the events of before workflows, each its session's, and what is linked", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(5)
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        const sessionId = SessionId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf35")
        const pull = "https://github.com/a/b/pull/1"
        const links = [
          forgeLink(`${pull}#top`),
          { kind: "url", target: "https://github.com/a/b/pull/2" }
        ]
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', ${JSON.stringify(links)}, 1, 7),
                 ('unreadable', 'Before', '', 'active', '{}', 1, 7)
        `
        // As it was written then: its session, and no subscriber.
        const eventId = EventId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf37")
        const record = {
          id: eventId,
          sessionId,
          event: {
            type: "decision_disputed",
            workstreamId,
            decisionId: earlierId(1),
            author: { type: "person", name: "Ada" },
            reason: ""
          },
          createdAt: 2,
          delivery: { type: "pending" }
        }
        yield* sql`
          INSERT INTO changes (cursor, created_at, change_json)
          VALUES (1, 2, ${JSON.stringify({ type: "event", record })})
        `
        yield* sql`
          INSERT INTO events (id, session_id, delivery, record_json, created_cursor, cursor)
          VALUES (${eventId}, ${sessionId}, 'pending', ${JSON.stringify(record)}, 1, 1)
        `
        assert.deepStrictEqual(yield* runMigrations, [
          [6, "workflows"],
          [7, "team_coordinator"]
        ])

        const rows = SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ key: Schema.String, url: Schema.String }),
          execute: () =>
            sql`
              SELECT events.subscriber_key AS key, links.url
              FROM events CROSS JOIN workstream_items AS links
            `
        })
        assert.deepStrictEqual(yield* rows(undefined), [{ key: `session:${sessionId}`, url: pull }])
        const stores = yield* Layer.build(StoresLive.pipe(Layer.provide(JiraSites.layer)))
        yield* Effect.gen(function* () {
          const events = yield* EventStore
          const [pending] = yield* events
            .pendingEvents({ machine: null })
            .pipe(Stream.take(1), Stream.runCollect)
          assert.deepStrictEqual(pending?.record.subscriber, { type: "session", sessionId })
          const reported = yield* events.reportDelivery(managed("report"), {
            sessionId,
            eventId,
            outcome: { type: "delivered" }
          })
          assert.strictEqual(reported.record.delivery.type, "delivered")
        }).pipe(Effect.provideContext(stores))
      })
    )

    it.effect(
      "keeps every session and enablement known before for the Coordinator's own machine",
      () =>
        Effect.gen(function* () {
          yield* runMigrationsThrough(6)
          const sql = yield* SqlClient.SqlClient
          const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
          yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', '[]', 1, 1)
        `
          yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}')`
          // One known by each of the records that name a session, and one by all.
          yield* sql`
          INSERT INTO session_attachments (session_id, workstream_id, attached_at, cursor)
          VALUES (${sessionAt(0)}, ${workstreamId}, 1, 1), (${sessionAt(1)}, ${workstreamId}, 1, 1)
        `
          yield* sql`
          INSERT INTO session_detachments (session_id, detached_at, cursor)
          VALUES (${sessionAt(0)}, 1, 1), (${sessionAt(2)}, 1, 1)
        `
          yield* sql`
          INSERT INTO session_closures (session_id, closed_at)
          VALUES (${sessionAt(0)}, 1), (${sessionAt(3)}, 1)
        `
          yield* sql`
          INSERT INTO checker_sessions (session_id) VALUES (${sessionAt(0)}), (${sessionAt(4)})
        `
          for (const n of [0, 5]) {
            yield* sql`
            INSERT INTO subscriptions (id, subscriber_key, target_key, subscription_json, cursor)
            VALUES (${`subscription-${n}`}, ${`session:${sessionAt(n)}`}, 'decision:x', '{}', 1)
          `
          }
          yield* sql`
          INSERT INTO events (id, subscriber_key, delivery, record_json, created_cursor, cursor)
          VALUES ('event', ${`session:${sessionAt(6)}`}, 'delivered', '{}', 1, 1)
        `
          for (const scope of [`session:${sessionAt(0)}`, `session:${sessionAt(7)}`, "client"]) {
            yield* sql`
            INSERT INTO idempotency_keys (scope, idempotency_key, operation, response_json)
            VALUES (${scope}, 'key', 'WriteSessionEntry', '{}')
          `
          }
          yield* sql`
          INSERT INTO workflow_enablements
            (enablement_id, manager_id, workflow_id, revision, kinds_json)
          VALUES ('enablement', 'manager', 'workflow', 1, '[]')
        `
          yield* runMigrations
          const Owned = Schema.Struct({ id: Schema.String, machine: Schema.Null })
          const owned = SqlSchema.findAll({
            Request: Schema.Void,
            Result: Owned,
            execute: () =>
              sql`SELECT session_id AS id, machine_id AS machine FROM session_machines ORDER BY session_id`
          })
          assert.deepStrictEqual(
            (yield* owned(undefined)).map(({ id }) => id),
            Array.from({ length: 8 }, (_, n) => sessionAt(n))
          )
          const enabled = SqlSchema.findAll({
            Request: Schema.Void,
            Result: Owned,
            execute: () =>
              sql`SELECT enablement_id AS id, machine_id AS machine FROM workflow_enablements`
          })
          assert.deepStrictEqual(yield* enabled(undefined), [{ id: "enablement", machine: null }])
        })
    )

    // A custom Jira site is known only from its token, which the migration does
    // not have: what each link was read as is stored with it.
    it.effect("keeps each item linked before as the provider it was read as", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(5)
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        const jira = { provider: "jira", repo: "OPS", number: 4 }
        const gitea = { provider: "gitea", repo: "team/app", number: 1 }
        const links = [
          issueLink("https://jira.acme.example/browse/OPS-4", jira),
          issueLink(eitherIssue("jira.example.test"), jira),
          issueLink(eitherIssue("git.example.test"), gitea),
          // A Gitea's repository named so, and an address no item was read at.
          issueLink("https://git.example.test/browse/OPS-7/issues/2", {
            provider: "gitea",
            repo: "browse/OPS-7",
            number: 2
          }),
          { kind: "issue", target: "https://jira.other.example/browse/OPS-9" }
        ]
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', ${JSON.stringify(links)}, 1, 7)
        `
        yield* runMigrations
        const items = [
          "https://git.example.test/browse/ops-7/issues/2",
          "https://git.example.test/team/app/issues/1",
          "https://jira.acme.example/browse/OPS-4",
          "https://jira.example.test/browse/OPS-4"
        ]
        const stores = yield* Layer.build(StoresLive.pipe(Layer.provide(JiraSites.layer)))
        yield* Effect.gen(function* () {
          const events = yield* EventStore
          const { workflow } = yield* (yield* WorkflowStore).writeVersion(managed("write"), {
            session: { id: SessionId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf35"), turn: 1 },
            agent: "Claude",
            definition: workflowDefinition("Answer")
          })
          yield* events.subscribeWorkflow(managed("follow"), {
            managerId: ManagerId.make("manager"),
            enablementId: EnablementId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf38"),
            workflowId: workflow.id,
            expectedRevision: 0,
            version: 1,
            workstreamId,
            createdBy: { type: "person", name: "Ada" }
          })
          assert.deepStrictEqual((yield* events.followedForgeItems).toSorted(), items)
        }).pipe(Effect.provideContext(stores))
      })
    )

    it.effect("has what a standing decision links and a session opened be its workstream's", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(5)
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        const turn = { id: "01a28d6d-51b4-7691-9683-4d6a4c07cf35", turn: 1 }
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', '[]', 1, 1)
        `
        const pointer = (action: string, link: object) => ({
          type: "pointer",
          turn,
          toolCallId: "call",
          action,
          link
        })
        // An issue at a custom Jira site, read as one when it was written.
        const jira = issueLink("https://jira.acme.example/browse/OPS-4", {
          provider: "jira",
          repo: "OPS",
          number: 4
        })
        for (const [n, kind, url, body] of [
          [1, "decision", pullAt(1), {}],
          [2, "decision", pullAt(2), {}],
          [3, "pointer", pullAt(3), pointer("commented", forgeLink(pullAt(3)))],
          [4, "pointer", pullAt(4), pointer("merged", forgeLink(pullAt(4)))],
          [5, "pointer", pullAt(5), pointer("pull_request_opened", forgeLink(pullAt(5)))],
          [6, "pointer", pullAt(5), pointer("pull_request_opened", forgeLink(pullAt(5)))],
          [7, "pointer", jira.target, pointer("issue_opened", jira)],
          // One that cannot be read is passed over.
          [8, "pointer", pullAt(8), {}]
        ] as const) {
          const entry = {
            id: earlierId(n),
            workstreamId,
            author: { type: "agent", name: "Claude" },
            session: turn,
            createdAt: 2,
            body
          }
          yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${n}, 2, '{}')`
          yield* sql`
            INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
            VALUES (${entry.id}, ${workstreamId}, ${kind}, ${n}, ${JSON.stringify(entry)})
          `
          yield* sql`INSERT INTO linked_items (entry_id, url) VALUES (${entry.id}, ${url})`
        }
        yield* sql`INSERT INTO superseded_decisions (decision_id) VALUES (${earlierId(1)})`
        yield* TestClock.adjust(9)
        yield* runMigrations
        const items = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ url: Schema.String, since: Schema.Number }),
          execute: () => sql`SELECT url, linked_since AS since FROM workstream_items ORDER BY url`
        })(undefined)
        assert.deepStrictEqual(
          items,
          [pullAt(2), pullAt(5), jira.target].map((url) => ({ url, since: 9 }))
        )
      })
    )

    it.effect("keeps an item linked by several addresses as one", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(5)
        const sql = yield* SqlClient.SqlClient
        const links = [forgeLink("https://www.github.com/A/b/pull/1/files")]
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES ('w', 'Before', '', 'active', ${JSON.stringify(links)}, 1, 1)
        `
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 2, '{}')`
        yield* sql`
          INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
          VALUES ('d', 'w', 'decision', 1, '{}')
        `
        for (const url of [pullAt(1), pullAt(1).replace("https:", "http:")]) {
          yield* sql`INSERT INTO linked_items (entry_id, url) VALUES ('d', ${url})`
        }
        yield* runMigrations
        const items = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ url: Schema.String }),
          execute: () => sql`SELECT url FROM workstream_items`
        })(undefined)
        assert.deepStrictEqual(items, [{ url: pullAt(1) }])
      })
    )

    // As ordinary writes keep them: a pull request and an issue are two items,
    // whichever links came first.
    it.effect("keeps a pull request and an issue of one number apart", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(5)
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        const turn = { id: "01a28d6d-51b4-7691-9683-4d6a4c07cf35", turn: 1 }
        const issue = issueLink(issueUrl(8), { provider: "github", repo: "a/b", number: 8 })
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', ${JSON.stringify([issue])}, 1, 1)
        `
        const pointer = {
          type: "pointer",
          turn,
          toolCallId: "call",
          action: "pull_request_opened",
          link: forgeLink(pullAt(8))
        }
        for (const [n, kind, body, urls] of [
          [1, "pointer", pointer, [pullAt(8)]],
          [2, "decision", {}, [pullAt(11), issueUrl(11)]]
        ] as const) {
          const entry = {
            id: earlierId(n),
            workstreamId,
            author: { type: "agent", name: "Claude" },
            session: turn,
            createdAt: 2,
            body
          }
          yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${n}, 2, '{}')`
          yield* sql`
            INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
            VALUES (${entry.id}, ${workstreamId}, ${kind}, ${n}, ${JSON.stringify(entry)})
          `
          for (const url of urls) {
            yield* sql`INSERT INTO linked_items (entry_id, url) VALUES (${entry.id}, ${url})`
          }
        }
        yield* runMigrations
        const items = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ url: Schema.String }),
          execute: () => sql`SELECT url FROM workstream_items`
        })(undefined)
        assert.sameMembers(
          items.map(({ url }) => url),
          [issueUrl(8), pullAt(8), pullAt(11), issueUrl(11)]
        )
      })
    )

    it.effect("refuses to change, replace or delete a workflow's version", () =>
      Effect.gen(function* () {
        yield* runMigrations
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}'), (2, 1, '{}')`
        yield* sql`
          INSERT INTO workflows (id, name, name_key, latest_version, created_at, updated_at)
          VALUES ('w', 'N', 'n', 1, 1, 1)
        `
        yield* sql`
          INSERT INTO workflow_versions (workflow_id, version, version_json, cursor)
          VALUES ('w', 1, '{}', 1)
        `
        for (const statement of [
          sql`UPDATE workflow_versions SET version_json = '[]'`,
          sql`DELETE FROM workflow_versions`,
          sql.onDialectOrElse({
            pg: () => sql`TRUNCATE workflow_versions`,
            orElse: () =>
              sql`
                INSERT OR REPLACE INTO workflow_versions (workflow_id, version, version_json, cursor)
                VALUES ('w', 1, '[]', 2)
              `
          })
        ]) {
          const error = yield* Effect.flip(statement)
          assert.match(String(error.reason.cause), /rows are never changed/)
        }
      })
    )

    it.effect("names its change log once, for good", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const ids = SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ id: ChangeLogId }),
          execute: () => sql`SELECT id FROM change_log`
        })
        yield* runMigrations
        const made = yield* ids(undefined)
        assert.strictEqual(made.length, 1)
        yield* runMigrations
        assert.deepStrictEqual(yield* ids(undefined), made)
        const { id } = yield* ChangeLog.pipe(Effect.provide(ChangeLog.layer))
        assert.strictEqual(id, made[0]?.id)
      })
    )

    it.effect("keeps every row while its cursors grow past 32 bits", () =>
      Effect.gen(function* () {
        yield* runMigrationsThrough(6)
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}')`
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES ('w', 't', '', 'active', '[]', 1, 1)
        `
        yield* sql`
          INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
          VALUES ('e', 'w', 'note', 1, '{}')
        `
        assert.deepStrictEqual(yield* runMigrations, [[7, "team_coordinator"]])

        // In every table whose rows name a change.
        const large = 2 ** 40
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${large}, 1, '{}')`
        yield* sql`
          INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
          VALUES ('f', 'w', 'note', ${large}, '{}')
        `
        yield* sql`
          INSERT INTO session_attachments (session_id, workstream_id, attached_at, cursor)
          VALUES ('s', 'w', 1, ${large})
        `
        yield* sql`
          INSERT INTO session_detachments (session_id, detached_at, cursor) VALUES ('s', 1, ${large})
        `
        yield* sql`
          INSERT INTO subscriptions (id, subscriber_key, target_key, subscription_json, cursor)
          VALUES ('u', 'session:s', 'decision:e', '{}', ${large})
        `
        yield* sql`
          INSERT INTO events (id, subscriber_key, delivery, record_json, created_cursor, cursor)
          VALUES ('v', 'session:s', 'pending', '{}', ${large}, ${large})
        `
        yield* sql`
          INSERT INTO forge_items (url, metadata_json, version, fetched_at, cursor)
          VALUES ('i', '{}', 1, 1, ${large})
        `
        yield* sql`
          INSERT INTO workflows (id, name, name_key, latest_version, created_at, updated_at)
          VALUES ('l', 'N', 'n', 1, 1, 1)
        `
        yield* sql`
          INSERT INTO workflow_versions (workflow_id, version, version_json, cursor)
          VALUES ('l', 1, '{}', ${large})
        `
        const entries = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ id: Schema.String, cursor: ChangeCursor }),
          execute: () => sql`SELECT id, cursor FROM entries ORDER BY cursor`
        })(undefined)
        assert.deepStrictEqual(entries, [
          { id: "e", cursor: 1 },
          { id: "f", cursor: large }
        ])
        // Still never changed, and still only a change's.
        for (const statement of [
          sql`UPDATE entries SET entry_json = '[]'`,
          sql`UPDATE changes SET cursor = 2 WHERE cursor = 1`,
          sql`
            INSERT INTO session_detachments (session_id, detached_at, cursor)
            VALUES ('t', 1, ${large + 1})
          `
        ]) {
          assert.strictEqual((yield* Effect.flip(statement))._tag, "SqlError")
        }
      })
    )

    it.effect("lets a subscriber follow a target once at a time, and keeps the ended ones", () =>
      Effect.gen(function* () {
        yield* runMigrations
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}')`
        const subscription = (id: string, endedAt: number | null) =>
          sql`
            INSERT INTO subscriptions
              (id, subscriber_key, target_key, ended_at, subscription_json, cursor)
            VALUES (${id}, 'session:s', 'decision:d', ${endedAt}, '{}', 1)
          `
        yield* subscription("ended", 5)
        yield* subscription("live", null)
        yield* subscription("ended again", 6)
        const error = yield* Effect.flip(subscription("second live", null))
        assert.strictEqual(error._tag, "SqlError")
        // Ended, it can be followed again.
        yield* sql`UPDATE subscriptions SET ended_at = 7 WHERE id = 'live'`
        yield* subscription("followed again", null)
      })
    )

    it.effect("refuses to change, replace, delete or truncate an entry or a change", () =>
      Effect.gen(function* () {
        yield* runMigrations
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1700000000000, '{}')`
        // A second change with no entry, so that a replacing entry could name it.
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (2, 1700000000001, '{}')`
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES ('w', 't', '', 'backlog', '[]', 1, 1)
        `
        yield* sql`
          INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
          VALUES ('e', 'w', 'note', 1, '{}')
        `
        for (const statement of [
          sql`UPDATE entries SET entry_json = '[]'`,
          sql`DELETE FROM entries`,
          sql`UPDATE changes SET change_json = '[]'`,
          sql`DELETE FROM changes`,
          ...sql.onDialectOrElse({
            pg: () => [
              // The tables that name an entry are truncated with it, or not at all.
              sql`TRUNCATE entries CASCADE`,
              sql`TRUNCATE changes CASCADE`,
              sql`
                INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 2, '[]')
                ON CONFLICT (cursor) DO UPDATE SET change_json = excluded.change_json
              `,
              sql`
                INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
                VALUES ('e', 'w', 'note', 1, '[]')
                ON CONFLICT (id) DO UPDATE SET entry_json = excluded.entry_json
              `
            ],
            orElse: () => [
              sql`INSERT OR REPLACE INTO changes (cursor, created_at, change_json) VALUES (1, 2, '[]')`,
              sql`
                INSERT OR REPLACE INTO entries (id, workstream_id, kind, cursor, entry_json)
                VALUES ('e', 'w', 'note', 1, '[]')
              `,
              sql`
                INSERT OR REPLACE INTO entries (id, workstream_id, kind, cursor, entry_json)
                VALUES ('other', 'w', 'note', 1, '[]')
              `,
              sql`REPLACE INTO changes (cursor, created_at, change_json) VALUES (1, 2, '[]')`,
              sql`
                INSERT OR REPLACE INTO entries (rowid, id, workstream_id, kind, cursor, entry_json)
                VALUES (1, 'other', 'w', 'note', 2, '[]')
              `,
              sql`
                REPLACE INTO entries (_rowid_, id, workstream_id, kind, cursor, entry_json)
                VALUES (1, 'other', 'w', 'note', 2, '[]')
              `
            ]
          })
        ]) {
          const error = yield* Effect.flip(statement)
          assert.match(String(error.reason.cause), /rows are never changed/)
        }
        const Row = Schema.Struct({ created_at: Schema.Number, entry_json: Schema.String })
        const rows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Row,
          execute: () =>
            sql`SELECT c.created_at, e.entry_json FROM entries e JOIN changes c ON c.cursor = e.cursor`
        })(undefined)
        // A millisecond timestamp past 32 bits comes back as a number on both.
        assert.deepStrictEqual(rows, [{ created_at: 1700000000000, entry_json: "{}" }])
      })
    )
  })
}
