import { canonicalItemUrl } from "@kunkodo/protocol"
import {
  Change,
  ChangeLogId,
  Entry,
  Links,
  SessionId,
  Subscription,
  SubscriptionId
} from "@kunkodo/protocol"
import { Clock, Effect, Option, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { Migrator, SqlClient, SqlSchema } from "effect/sql"
import { linkedItemUrls, ownItemsOf, ownLinks, workstreamItemsOf } from "./EventRows.ts"

/**
 * The Coordinator's migrations. One set serves both of its dialects, SQLite
 * for the solo Coordinator and Postgres for a team (decision 0020), so they
 * keep to portable SQL: ids are TEXT UUIDv7, JSON goes in TEXT columns and is
 * decoded with Schema, timestamps are BIGINT Unix milliseconds, as everywhere
 * in the protocol (workstream-coordinator-core 0012). No table is STRICT,
 * which Postgres does not know. Where a dialect really differs, branch with
 * `sql.onDialectOrElse`. They only go forward: add each one under the next
 * id, as `"0002_<name>": Effect.gen(…)`.
 */
export const migrationSteps = {
  // The change log, and what it records: workstreams, their entries, the
  // sessions attached to them, and the idempotency keys of the writes.
  //
  // `changes.cursor` starts at one and has no gaps. Every write appends its
  // changes in the same transaction as the rows they describe, so the log is
  // the whole record (`Change`). Entries and changes are never updated or
  // deleted: triggers refuse it, on both dialects.
  "0001_workstreams": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE changes (
        cursor INTEGER PRIMARY KEY NOT NULL CHECK (cursor > 0),
        created_at BIGINT NOT NULL CHECK (created_at >= 0),
        change_json TEXT NOT NULL
      )
    `
    yield* sql`
      CREATE TABLE workstreams (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        brief TEXT NOT NULL,
        stage TEXT NOT NULL,
        links_json TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )
    `
    // `kind` is the body's type, so that a reference can be checked without
    // decoding the entry. `cursor` is the change that recorded it: its place
    // in the log.
    yield* sql`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY NOT NULL,
        workstream_id TEXT NOT NULL REFERENCES workstreams (id),
        kind TEXT NOT NULL,
        cursor INTEGER NOT NULL UNIQUE REFERENCES changes (cursor),
        entry_json TEXT NOT NULL
      )
    `
    yield* sql`CREATE INDEX entries_workstream ON entries (workstream_id, cursor)`
    // A session is in at most one workstream. `cursor` is the change that put
    // it there.
    yield* sql`
      CREATE TABLE session_attachments (
        session_id TEXT PRIMARY KEY NOT NULL,
        workstream_id TEXT NOT NULL REFERENCES workstreams (id),
        attached_at BIGINT NOT NULL,
        cursor INTEGER NOT NULL REFERENCES changes (cursor)
      )
    `
    yield* sql`
      CREATE INDEX session_attachments_workstream
        ON session_attachments (workstream_id, attached_at, session_id)
    `
    // `scope` is `client` for the engineer's writes, and `session:<id>` for
    // the writes made for a session. `response_json` is what the first call
    // answered, which a retry gets again.
    yield* sql`
      CREATE TABLE idempotency_keys (
        scope TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        operation TEXT NOT NULL,
        response_json TEXT NOT NULL,
        PRIMARY KEY (scope, idempotency_key)
      )
    `
    yield* sql.onDialectOrElse({
      pg: () =>
        Effect.gen(function* () {
          yield* sql`
            CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              RAISE EXCEPTION '% rows are never changed', TG_TABLE_NAME;
            END
            $$
          `
          yield* sql`
            CREATE TRIGGER changes_immutable BEFORE UPDATE OR DELETE ON changes
            FOR EACH ROW EXECUTE FUNCTION refuse_change()
          `
          yield* sql`
            CREATE TRIGGER entries_immutable BEFORE UPDATE OR DELETE ON entries
            FOR EACH ROW EXECUTE FUNCTION refuse_change()
          `
          // TRUNCATE fires no row trigger. `INSERT … ON CONFLICT DO UPDATE`
          // fires the UPDATE one above.
          yield* sql`
            CREATE TRIGGER changes_no_truncate BEFORE TRUNCATE ON changes
            FOR EACH STATEMENT EXECUTE FUNCTION refuse_change()
          `
          yield* sql`
            CREATE TRIGGER entries_no_truncate BEFORE TRUNCATE ON entries
            FOR EACH STATEMENT EXECUTE FUNCTION refuse_change()
          `
        }),
      orElse: () =>
        Effect.gen(function* () {
          yield* sql`
            CREATE TRIGGER changes_no_update BEFORE UPDATE ON changes
            BEGIN SELECT RAISE(ABORT, 'changes rows are never changed'); END
          `
          yield* sql`
            CREATE TRIGGER changes_no_delete BEFORE DELETE ON changes
            BEGIN SELECT RAISE(ABORT, 'changes rows are never changed'); END
          `
          yield* sql`
            CREATE TRIGGER entries_no_update BEFORE UPDATE ON entries
            BEGIN SELECT RAISE(ABORT, 'entries rows are never changed'); END
          `
          yield* sql`
            CREATE TRIGGER entries_no_delete BEFORE DELETE ON entries
            BEGIN SELECT RAISE(ABORT, 'entries rows are never changed'); END
          `
          // `INSERT OR REPLACE` deletes the row it conflicts with without
          // firing a DELETE trigger (unless recursive triggers are on), so an
          // insert that would conflict is refused before it gets that far. That
          // includes the hidden `rowid` of `entries`, whose key is TEXT.
          yield* sql`
            CREATE TRIGGER changes_no_replace BEFORE INSERT ON changes
            WHEN EXISTS (SELECT 1 FROM changes WHERE cursor = NEW.cursor)
            BEGIN SELECT RAISE(ABORT, 'changes rows are never changed'); END
          `
          yield* sql`
            CREATE TRIGGER entries_no_replace BEFORE INSERT ON entries
            WHEN EXISTS (
              SELECT 1 FROM entries
              WHERE id = NEW.id OR cursor = NEW.cursor OR rowid = NEW.rowid
            )
            BEGIN SELECT RAISE(ABORT, 'entries rows are never changed'); END
          `
        })
    })
  }),

  // When each session was last taken out of a workstream, so that an agent can
  // be told why its session is in none (workstream-coordinator-core 0028). A
  // session's attachment row goes when it is detached, so this keeps the last
  // detach of each, filled in from the change log for the detaches before it.
  "0002_session_detachments": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE session_detachments (
        session_id TEXT PRIMARY KEY NOT NULL,
        detached_at BIGINT NOT NULL,
        cursor INTEGER NOT NULL REFERENCES changes (cursor)
      )
    `
    const changes = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ cursor: Schema.Int, createdAt: Schema.Int, json: Schema.String }),
      execute: () =>
        sql`SELECT cursor, created_at AS "createdAt", change_json AS json FROM changes ORDER BY cursor`
    })(undefined)
    const detached = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({ type: Schema.Literal("session_detached"), sessionId: SessionId })
      )
    )
    for (const { cursor, createdAt, json } of changes) {
      const change = detached(json)
      if (Option.isNone(change)) continue
      yield* sql`
        INSERT INTO session_detachments (session_id, detached_at, cursor)
        VALUES (${change.value.sessionId}, ${createdAt}, ${cursor})
        ON CONFLICT (session_id) DO UPDATE
        SET detached_at = excluded.detached_at, cursor = excluded.cursor
      `
    }
  }),

  "0003_checker_sessions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // A session keeps its role even when an engineer detaches it.
    yield* sql`CREATE TABLE checker_sessions (session_id TEXT PRIMARY KEY NOT NULL)`
  }),

  // What sessions follow, the events recorded for them and what the
  // Coordinator last read of each forge item (events-integrations 0002–0004,
  // 0007, 0008). Unlike entries, these rows change: a subscription ends, an
  // event is delivered, an item is read anew. Each change appends the row's
  // new full state to the log, in the same transaction, and `cursor` is that
  // change's.
  "0004_events": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // `subscriber_key` is `session:<id>`; `target_key` is `decision:<id>` or
    // `forge_item:<workstream id>:<the item's address>`, and `item_url` the
    // address alone, for the events of an item followed from any workstream.
    // A subscriber follows a target at most once at a time: the ended ones
    // are kept. A live one's `cursor` is the change that made it, so live ones
    // are listed in log order.
    yield* sql`
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY NOT NULL,
        subscriber_key TEXT NOT NULL,
        target_key TEXT NOT NULL,
        item_url TEXT,
        ended_at BIGINT,
        subscription_json TEXT NOT NULL,
        cursor INTEGER NOT NULL REFERENCES changes (cursor)
      )
    `
    yield* sql`
      CREATE UNIQUE INDEX subscriptions_live ON subscriptions (subscriber_key, target_key)
      WHERE ended_at IS NULL
    `
    yield* sql`
      CREATE INDEX subscriptions_target ON subscriptions (target_key, cursor) WHERE ended_at IS NULL
    `
    yield* sql`
      CREATE INDEX subscriptions_item ON subscriptions (item_url, cursor) WHERE ended_at IS NULL
    `
    // The sessions the Agent Manager said were closed: they follow nothing
    // again. A session the Coordinator never saw may be among them.
    yield* sql`
      CREATE TABLE session_closures (
        session_id TEXT PRIMARY KEY NOT NULL,
        closed_at BIGINT NOT NULL
      )
    `
    // `delivery` is the delivery's type, so that pending events are found
    // without decoding them. `created_cursor` is the change that recorded it.
    yield* sql`
      CREATE TABLE events (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL,
        subscription_id TEXT REFERENCES subscriptions (id),
        delivery TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_cursor INTEGER NOT NULL UNIQUE REFERENCES changes (cursor),
        cursor INTEGER NOT NULL REFERENCES changes (cursor)
      )
    `
    yield* sql`CREATE INDEX events_session ON events (session_id, created_cursor)`
    // Keyed by the item's address, as `recogniseForgeItem` writes it.
    // `metadata_json` is as last logged; `version` counts the readings kept,
    // and a reading based on another is refused; `fetched_at` is the last.
    yield* sql`
      CREATE TABLE forge_items (
        url TEXT PRIMARY KEY NOT NULL,
        metadata_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        fetched_at BIGINT NOT NULL,
        cursor INTEGER NOT NULL REFERENCES changes (cursor)
      )
    `
    // The comments of an item already seen, so that each is recorded once.
    yield* sql`
      CREATE TABLE forge_comments (
        url TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        PRIMARY KEY (url, comment_id)
      )
    `
    yield* followEarlierDecisions
  }),

  // What the store reads of entries without decoding them, kept with each
  // write; rows are only added, as entries are.
  //
  // The forge items an entry links, so that the poller finds what to read
  // without decoding every decision (evidence-pointers-jira 0001,
  // events-integrations 0010): a decision's recognised links and a pointer's
  // link, by the item's address; and the decisions a later one superseded,
  // whose links are polled no more. Filled in for the decisions before it.
  //
  // The evidence of each session's turn, one at most, and the evidence entry
  // that lists each decision, one at most (0007). There was no evidence
  // before it.
  "0005_entry_indexes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE linked_items (
        entry_id TEXT NOT NULL REFERENCES entries (id),
        url TEXT NOT NULL,
        PRIMARY KEY (entry_id, url)
      )
    `
    yield* sql`
      CREATE TABLE superseded_decisions (
        decision_id TEXT PRIMARY KEY NOT NULL REFERENCES entries (id)
      )
    `
    yield* sql`
      CREATE TABLE evidence_turns (
        session_id TEXT NOT NULL,
        turn BIGINT NOT NULL,
        entry_id TEXT NOT NULL REFERENCES entries (id),
        PRIMARY KEY (session_id, turn)
      )
    `
    yield* sql`
      CREATE TABLE evidenced_decisions (
        decision_id TEXT PRIMARY KEY NOT NULL REFERENCES entries (id),
        entry_id TEXT NOT NULL REFERENCES entries (id)
      )
    `
    yield* keepEarlierLinks
  }),

  // The library of workflows, and enabled workflows as subscribers (workflows
  // 0002, 0004, 0008, 0009).
  "0006_workflows": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // `name` is the latest version's, and `name_key` what no two workflows
    // share (`nameKey`).
    yield* sql`
      CREATE TABLE workflows (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        latest_version INTEGER NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )
    `
    // Never updated or deleted, as entries are not.
    yield* sql`
      CREATE TABLE workflow_versions (
        workflow_id TEXT NOT NULL REFERENCES workflows (id),
        version INTEGER NOT NULL CHECK (version > 0),
        version_json TEXT NOT NULL,
        cursor INTEGER NOT NULL UNIQUE REFERENCES changes (cursor),
        PRIMARY KEY (workflow_id, version)
      )
    `
    yield* sql.onDialectOrElse({
      pg: () =>
        Effect.gen(function* () {
          yield* sql`
            CREATE TRIGGER workflow_versions_immutable BEFORE UPDATE OR DELETE ON workflow_versions
            FOR EACH ROW EXECUTE FUNCTION refuse_change()
          `
          yield* sql`
            CREATE TRIGGER workflow_versions_no_truncate BEFORE TRUNCATE ON workflow_versions
            FOR EACH STATEMENT EXECUTE FUNCTION refuse_change()
          `
        }),
      orElse: () =>
        Effect.gen(function* () {
          yield* sql`
            CREATE TRIGGER workflow_versions_no_update BEFORE UPDATE ON workflow_versions
            BEGIN SELECT RAISE(ABORT, 'workflow_versions rows are never changed'); END
          `
          yield* sql`
            CREATE TRIGGER workflow_versions_no_delete BEFORE DELETE ON workflow_versions
            BEGIN SELECT RAISE(ABORT, 'workflow_versions rows are never changed'); END
          `
          yield* sql`
            CREATE TRIGGER workflow_versions_no_replace BEFORE INSERT ON workflow_versions
            WHEN EXISTS (
              SELECT 1 FROM workflow_versions
              WHERE (workflow_id = NEW.workflow_id AND version = NEW.version)
                OR cursor = NEW.cursor OR rowid = NEW.rowid
            )
            BEGIN SELECT RAISE(ABORT, 'workflow_versions rows are never changed'); END
          `
        })
    })
    // What is kept of each enablement for good, a disabled one included
    // (`Enablement`): `revision` counts the changes of what it follows, so
    // that one that comes late is refused, and `kinds_json` says since when it
    // follows each kind.
    yield* sql`
      CREATE TABLE workflow_enablements (
        enablement_id TEXT PRIMARY KEY NOT NULL,
        manager_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        revision BIGINT NOT NULL,
        kinds_json TEXT NOT NULL,
        disabled_at BIGINT
      )
    `
    // An event is for a subscriber, `session:<id>` or `workflow:<enablement
    // id>`, and no longer only for a session. SQLite cannot drop a column's
    // NOT NULL, so the table is made anew, on both dialects alike. The
    // records keep their JSON: one that names only its session reads as that
    // session's (`EventRecord`).
    yield* sql`
      CREATE TABLE subscriber_events (
        id TEXT PRIMARY KEY NOT NULL,
        subscriber_key TEXT NOT NULL,
        subscription_id TEXT REFERENCES subscriptions (id),
        delivery TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_cursor INTEGER NOT NULL UNIQUE REFERENCES changes (cursor),
        cursor INTEGER NOT NULL REFERENCES changes (cursor)
      )
    `
    yield* sql`
      INSERT INTO subscriber_events
        (id, subscriber_key, subscription_id, delivery, record_json, created_cursor, cursor)
      SELECT id, 'session:' || session_id, subscription_id, delivery, record_json,
             created_cursor, cursor
      FROM events
    `
    yield* sql`DROP TABLE events`
    yield* sql`ALTER TABLE subscriber_events RENAME TO events`
    yield* sql`CREATE INDEX events_subscriber ON events (subscriber_key, created_cursor)`
    // What links each forge item in a workstream now, for the workflows that
    // follow it: the workstream itself, a pointer to what a session opened, or
    // a decision that is not superseded, by the entry's id. `url` is the
    // item's canonical address, whatever address links it.
    yield* sql`
      CREATE TABLE workstream_links (
        workstream_id TEXT NOT NULL REFERENCES workstreams (id),
        source TEXT NOT NULL,
        url TEXT NOT NULL,
        PRIMARY KEY (workstream_id, source, url)
      )
    `
    yield* sql`CREATE INDEX workstream_links_url ON workstream_links (url, workstream_id)`
    // Each such item once, and since when it is linked with no break.
    yield* sql`
      CREATE TABLE workstream_items (
        workstream_id TEXT NOT NULL REFERENCES workstreams (id),
        url TEXT NOT NULL,
        linked_since BIGINT NOT NULL,
        PRIMARY KEY (workstream_id, url)
      )
    `
    yield* sql`CREATE INDEX workstream_items_url ON workstream_items (url)`
    yield* keepLinkedNow
  }),

  // The team Coordinator (team-coordinator 0002, 0004).
  "0007_team_coordinator": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Which change log this is, in its one row, for whoever keeps a cursor of
    // it. Made here and never changed.
    yield* sql`CREATE TABLE change_log (id TEXT PRIMARY KEY NOT NULL)`
    const random = yield* SecureRandom.SecureRandom
    const id = yield* random
      .uuidV7()
      .pipe(Effect.flatMap(Schema.decodeEffect(ChangeLogId)), Effect.orDie)
    yield* sql`INSERT INTO change_log (id) VALUES (${id})`
    yield* sql`
      CREATE TABLE members (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        created BIGINT NOT NULL,
        revoked BIGINT
      )
    `
    yield* sql`
      CREATE TABLE local_member (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        member_id TEXT NOT NULL REFERENCES members(id)
      )
    `
    yield* sql`
      CREATE TABLE machines (
        id TEXT PRIMARY KEY NOT NULL,
        member_id TEXT NOT NULL REFERENCES members(id),
        manager_id TEXT,
        label TEXT NOT NULL,
        secret TEXT NOT NULL,
        created BIGINT NOT NULL,
        revoked BIGINT
      )
    `
    yield* sql`CREATE INDEX machines_by_member ON machines (member_id)`
    yield* sql`
      CREATE TABLE invitations (
        id TEXT PRIMARY KEY NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        invited_by TEXT REFERENCES members(id),
        invited_by_machine TEXT REFERENCES machines(id),
        name TEXT,
        member_id TEXT REFERENCES members(id),
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        created BIGINT NOT NULL,
        expires BIGINT NOT NULL,
        used BIGINT
      )
    `
    // The machine each session is on, null for the Coordinator's own: whose
    // Agent Manager writes for it and is told its events. The sessions known
    // so far are its own, from every record that names one.
    yield* sql`
      CREATE TABLE session_machines (
        session_id TEXT PRIMARY KEY NOT NULL,
        machine_id TEXT REFERENCES machines(id)
      )
    `
    yield* sql`
      INSERT INTO session_machines (session_id)
      SELECT session_id FROM session_attachments
      UNION SELECT session_id FROM session_detachments
      UNION SELECT session_id FROM session_closures
      UNION SELECT session_id FROM checker_sessions
      UNION SELECT SUBSTR(subscriber_key, 9) FROM subscriptions
        WHERE subscriber_key LIKE 'session:%'
      UNION SELECT SUBSTR(subscriber_key, 9) FROM events WHERE subscriber_key LIKE 'session:%'
      UNION SELECT SUBSTR(scope, 9) FROM idempotency_keys WHERE scope LIKE 'session:%'
    `
    yield* sql`
      CREATE INDEX session_machines_by_machine ON session_machines (machine_id, session_id)
    `
    yield* sql`
      CREATE TABLE transcript_updates (
        session_id TEXT NOT NULL REFERENCES session_machines(session_id),
        cursor BIGINT NOT NULL CHECK (cursor > 0),
        timestamp BIGINT NOT NULL,
        update_json TEXT NOT NULL,
        cut BIGINT CHECK (cut > 0),
        export_revision BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, cursor)
      )
    `
    yield* sql`
      CREATE TABLE workflow_export_pins (
        enablement_id TEXT PRIMARY KEY NOT NULL,
        machine_id TEXT REFERENCES machines(id),
        workstream_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        operation BIGINT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1))
      )
    `
    yield* sql`CREATE INDEX workflow_export_pins_workstream ON workflow_export_pins (workstream_id)`
    yield* sql`CREATE TABLE workflow_export_revision (revision BIGINT NOT NULL)`
    yield* sql`INSERT INTO workflow_export_revision (revision) VALUES (0)`
    yield* sql`CREATE TABLE transcript_export_revision (revision BIGINT NOT NULL)`
    yield* sql`INSERT INTO transcript_export_revision (revision) VALUES (0)`
    yield* sql`
      CREATE TABLE workstream_imports (
        id TEXT PRIMARY KEY NOT NULL,
        owner TEXT NOT NULL UNIQUE,
        header_json TEXT NOT NULL,
        updated_at BIGINT NOT NULL,
        receipt_json TEXT
      )
    `
    yield* sql`
      CREATE TABLE workstream_import_pages (
        import_id TEXT NOT NULL REFERENCES workstream_imports(id) ON DELETE CASCADE,
        page_index BIGINT NOT NULL,
        complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
        records_json TEXT NOT NULL,
        PRIMARY KEY (import_id, page_index)
      )
    `
    // The accounts that each machine's write tokens are for, as it last
    // reported them (`ReportForgeAccounts`): null is the Coordinator's own.
    yield* sql`
      CREATE TABLE forge_accounts (
        machine_id TEXT REFERENCES machines(id),
        member_id TEXT NOT NULL REFERENCES members(id),
        provider TEXT NOT NULL,
        host TEXT NOT NULL,
        account_id TEXT NOT NULL,
        login TEXT NOT NULL
      )
    `
    yield* sql`
      CREATE INDEX forge_accounts_by_account ON forge_accounts (provider, host, account_id)
    `
    yield* sql`CREATE INDEX forge_accounts_by_machine ON forge_accounts (machine_id)`
    // How many reports each machine has made, by its id or `local`, so that
    // one that arrives late replaces nothing.
    yield* sql`
      CREATE TABLE forge_account_reports (
        machine TEXT PRIMARY KEY NOT NULL,
        revision BIGINT NOT NULL
      )
    `
    yield* sql`ALTER TABLE workflow_enablements ADD COLUMN machine_id TEXT REFERENCES machines(id)`
    yield* sql`CREATE INDEX invitations_by_inviter ON invitations (invited_by)`
    yield* sql`CREATE INDEX invitations_by_machine ON invitations (invited_by_machine)`
    // INTEGER is 32 bits on Postgres and 64 on SQLite, and a cursor is a
    // number as large as the protocol's. Each foreign key is checked anew.
    yield* sql.onDialectOrElse({
      pg: () =>
        Effect.forEach(
          cursorColumns,
          ([table, column]) =>
            sql`ALTER TABLE ${sql(table)} ALTER COLUMN ${sql(column)} TYPE BIGINT`,
          { discard: true }
        ),
      orElse: () => Effect.void
    })
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto))
}

/** Every column that holds a cursor and was made INTEGER, by migration 0006. */
const cursorColumns = [
  ["changes", "cursor"],
  ["entries", "cursor"],
  ["session_attachments", "cursor"],
  ["session_detachments", "cursor"],
  ["subscriptions", "cursor"],
  ["forge_items", "cursor"],
  ["workflow_versions", "cursor"],
  ["events", "created_cursor"],
  ["events", "cursor"]
] as const

/**
 * What is linked in each workstream as the migration runs, but for links and
 * pointers that cannot be read. Since now: no workflow was enabled before, so
 * since when before that changes nothing.
 */
const keepLinkedNow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const now = yield* Clock.currentTimeMillis
  const keep = Effect.fnUntraced(function* (
    workstreamId: string,
    source: string,
    items: ReadonlyArray<string>
  ) {
    for (const url of items) {
      yield* sql`
        INSERT INTO workstream_links (workstream_id, source, url)
        VALUES (${workstreamId}, ${source}, ${url})
        ON CONFLICT (workstream_id, source, url) DO NOTHING
      `
      yield* sql`
        INSERT INTO workstream_items (workstream_id, url, linked_since)
        VALUES (${workstreamId}, ${url}, ${now})
        ON CONFLICT (workstream_id, url) DO NOTHING
      `
    }
  })
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.String, json: Schema.String }),
    execute: () => sql`SELECT id, links_json AS json FROM workstreams ORDER BY id`
  })(undefined)
  const readLinks = Schema.decodeUnknownOption(Schema.fromJsonString(Links))
  for (const { id, json } of rows) {
    const links = readLinks(json)
    if (Option.isSome(links)) yield* keep(id, ownLinks, ownItemsOf(links.value))
  }
  const decided = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.String, workstreamId: Schema.String, url: Schema.String }),
    execute: () =>
      sql`
        SELECT entries.id, entries.workstream_id AS "workstreamId", items.url
        FROM linked_items AS items
        JOIN entries ON entries.id = items.entry_id
        WHERE entries.kind = 'decision'
          AND NOT EXISTS (
            SELECT 1 FROM superseded_decisions AS superseded
            WHERE superseded.decision_id = items.entry_id
          )
      `
  })(undefined)
  for (const { id, workstreamId, url } of decided) {
    yield* keep(workstreamId, id, [canonicalItemUrl(url)])
  }
  const pointers = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ json: Schema.String }),
    execute: () => sql`SELECT entry_json AS json FROM entries WHERE kind = 'pointer'`
  })(undefined)
  const readEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))
  for (const { json } of pointers) {
    const entry = readEntry(json)
    if (Option.isNone(entry)) continue
    const { id, workstreamId, body } = entry.value
    yield* keep(workstreamId, id, workstreamItemsOf(body))
  }
})

/**
 * What the decisions before linked items linked and superseded, as a write
 * keeps them now (`keepLinks`). A decision is superseded only by a later one
 * that names it, as `deriveDecisionStates` has it; an entry that cannot be
 * read is passed over, as the poller passed over it.
 */
const keepEarlierLinks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ json: Schema.String }),
    execute: () =>
      sql`SELECT entry_json AS json FROM entries WHERE kind = 'decision' ORDER BY cursor`
  })(undefined)
  const readEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))
  const earlier = new Set<string>()
  for (const { json } of rows) {
    const entry = readEntry(json)
    if (Option.isNone(entry)) continue
    const { id, body } = entry.value
    if (body.type !== "decision") continue
    for (const url of linkedItemUrls(body)) {
      yield* sql`
        INSERT INTO linked_items (entry_id, url) VALUES (${id}, ${url})
        ON CONFLICT (entry_id, url) DO NOTHING
      `
    }
    for (const target of body.supersedes) {
      if (!earlier.has(target)) continue
      yield* sql`
        INSERT INTO superseded_decisions (decision_id) VALUES (${target})
        ON CONFLICT (decision_id) DO NOTHING
      `
    }
    earlier.add(id)
  }
})

/**
 * Each agent session follows the decisions it wrote before subscriptions
 * were kept, as it would had it written them now (events-integrations 0002):
 * each subscription is a row and a change with its full state, in log order
 * of the decisions. A session that closed meanwhile is not known here; the
 * Agent Manager ends its subscriptions when it next connects.
 */
const followEarlierDecisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const random = yield* SecureRandom.SecureRandom
  const now = yield* Clock.currentTimeMillis
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ json: Schema.String }),
    execute: () =>
      sql`
        SELECT entry_json AS json FROM entries
        WHERE kind = 'decision'
        ORDER BY cursor
      `
  })(undefined)
  const readEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))
  const encodeChange = Schema.encodeEffect(Schema.fromJsonString(Change))
  const checkers = new Set(
    (yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ sessionId: Schema.String }),
      execute: () => sql`SELECT session_id AS "sessionId" FROM checker_sessions`
    })(undefined)).map(({ sessionId }) => sessionId)
  )
  for (const { json } of rows) {
    const entry = readEntry(json)
    if (Option.isNone(entry)) continue
    const { id, workstreamId, author, session, createdAt } = entry.value
    if (author.type !== "agent" || session === undefined || checkers.has(session.id)) continue
    const subscriptionId = yield* random
      .uuidV7()
      .pipe(Effect.flatMap(Schema.decodeEffect(SubscriptionId)), Effect.orDie)
    const subscription: Subscription = {
      id: subscriptionId,
      subscriber: { type: "session", sessionId: session.id },
      target: { type: "decision", workstreamId, decisionId: id },
      createdBy: author,
      createdAt
    }
    const change = yield* encodeChange({ type: "subscription", subscription })
    const [{ cursor }] = yield* SqlSchema.findNonEmpty({
      Request: Schema.Void,
      Result: Schema.Struct({ cursor: Schema.Int }),
      execute: () =>
        sql`
          INSERT INTO changes (cursor, created_at, change_json)
          SELECT COALESCE(MAX(cursor), 0) + 1, CAST(${now} AS BIGINT), CAST(${change} AS TEXT)
          FROM changes
          RETURNING cursor
        `
    })(undefined)
    yield* sql`
      INSERT INTO subscriptions (id, subscriber_key, target_key, subscription_json, cursor)
      VALUES (${subscriptionId}, ${`session:${session.id}`}, ${`decision:${id}`},
              ${yield* Schema.encodeEffect(Schema.fromJsonString(Subscription))(subscription)},
              ${cursor})
    `
  }
}).pipe(Effect.provide(SecureRandom.layerWebCrypto))

export const migrations = Migrator.fromRecord(migrationSteps)

/**
 * Runs the migrations on whichever `SqlClient` is provided. Effect's
 * generic Migrator, rather than a driver's, so the same code runs on both
 * dialects.
 */
export const runMigrations = Migrator.make({})({ loader: migrations })
