import { Effect } from "effect"
import { Migrator, SqlClient } from "effect/sql"

/**
 * The Agent Manager's schema migrations, run in id order on startup, all in
 * one transaction. They only go forward (decision 0020): never edit one that
 * has shipped, add the next id instead, as `"0009_<name>": Effect.gen(…)`.
 *
 * Conventions: ids are TEXT UUIDv7, timestamps are INTEGER Unix milliseconds,
 * and JSON goes in TEXT columns decoded with Schema. Tables are STRICT, so
 * SQLite enforces the column types.
 */
export const migrations = Migrator.fromRecord({
  // Registered projects (decision 0010). Removing a project sets
  // `removed_at` and keeps the row, so its closed sessions keep a project to
  // point at. Only one live project may hold a path.
  "0001_projects": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        removed_at INTEGER
      ) STRICT
    `
    yield* sql`
      CREATE UNIQUE INDEX projects_live_path ON projects (path) WHERE removed_at IS NULL
    `
  }),

  // Sessions. `native_session_id` is the driver's own id (the Agent SDK's
  // `session_id`, Codex's `threadId`), which never leaves the driver and the
  // store (decision 0007). `interrupted_at` is set when a restart finds the
  // session mid-turn, and `memory_lost_at` when the agent turns out to have
  // lost the native session, both until the agent has been told.
  // `running_agent` is the kind of agent that was started for the session, from
  // before its process starts until all that it left has been ended.
  "0002_sessions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects (id),
        agent TEXT NOT NULL,
        title TEXT,
        checkout TEXT NOT NULL,
        state TEXT NOT NULL,
        closed_at INTEGER,
        config TEXT NOT NULL,
        native_session_id TEXT,
        interrupted_at INTEGER,
        memory_lost_at INTEGER,
        running_agent TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`CREATE INDEX sessions_project ON sessions (project_id, created_at, id)`
  }),

  // The per-session update log, which is the transcript. `cursor` starts at
  // one and has no gaps within a session.
  "0003_session_updates": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE session_updates (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        cursor INTEGER NOT NULL CHECK (cursor > 0),
        timestamp INTEGER NOT NULL CHECK (timestamp >= 0),
        update_json TEXT NOT NULL,
        PRIMARY KEY (session_id, cursor)
      ) STRICT, WITHOUT ROWID
    `
  }),

  // Permission requests. `outcome` is NULL while the request is pending.
  "0004_permission_requests": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE permission_requests (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions (id),
        request TEXT NOT NULL,
        outcome TEXT,
        created_at INTEGER NOT NULL,
        answered_at INTEGER
      ) STRICT
    `
    yield* sql`
      CREATE INDEX permission_requests_pending
        ON permission_requests (session_id, created_at, id)
        WHERE outcome IS NULL
    `
  }),

  // Every prompt accepted for a session, beside its `user_message` in the
  // update log, which holds the content. A prompt with neither timestamp is
  // still to be handed to the agent, in cursor order, whether or not the Agent
  // Manager restarted since. `idempotency_key` is scoped to the session.
  "0005_prompts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE prompts (
        session_id TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT,
        dispatched_at INTEGER,
        dropped_at INTEGER,
        PRIMARY KEY (session_id, cursor),
        FOREIGN KEY (session_id, cursor) REFERENCES session_updates (session_id, cursor),
        CHECK (dispatched_at IS NULL OR dropped_at IS NULL)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      CREATE UNIQUE INDEX prompts_idempotency_key
        ON prompts (session_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL
    `
    yield* sql`
      CREATE INDEX prompts_undispatched ON prompts (session_id, cursor)
        WHERE dispatched_at IS NULL AND dropped_at IS NULL
    `
  }),

  // The list of sessions as a feed. `revision` is a session's place in the
  // order in which the summaries of all sessions last changed: every such
  // change gives its session the highest revision plus one, so a client that
  // has seen everything up to a revision asks for what lies after it. The
  // sessions that exist get theirs in the order they were created.
  //
  // `store_identity` names this database, with one row. A revision from
  // another database, as after the data directory was replaced, says nothing
  // here, and its holder has to start again.
  "0006_session_list": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`
    yield* sql`
      UPDATE sessions SET revision = numbered.position
      FROM (
        SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS position FROM sessions
      ) AS numbered
      WHERE sessions.id = numbered.id
    `
    yield* sql`CREATE UNIQUE INDEX sessions_revision ON sessions (revision)`
    yield* sql`CREATE TABLE store_identity (id TEXT PRIMARY KEY NOT NULL) STRICT`
    yield* sql`INSERT INTO store_identity (id) VALUES (lower(hex(randomblob(16))))`
  }),

  // What the engineer chose for the new sessions of an agent, in place of the
  // driver's own default. No row: no choice. Only the mode so far.
  "0007_agent_defaults": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE agent_defaults (
        agent TEXT PRIMARY KEY NOT NULL,
        mode TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
  }),

  // As for prompts, keep the content in the log. An unanswered batch has no
  // resolution cursor. Keep answered ids too, to distinguish a second answer.
  "0008_question_requests": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE question_requests (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        resolved INTEGER,
        FOREIGN KEY (session_id, cursor) REFERENCES session_updates (session_id, cursor),
        FOREIGN KEY (session_id, resolved) REFERENCES session_updates (session_id, cursor)
      ) STRICT
    `
    yield* sql`
      CREATE INDEX question_requests_pending ON question_requests (session_id, cursor)
        WHERE resolved IS NULL
    `
  }),

  // Creation keys, unlike PromptSession keys, are scoped to the whole store.
  // The optional result is the outcome of the start, never the session's
  // current workstream. A crash during the Coordinator write leaves it unconfirmed.
  "0009_session_creation": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE session_creations (
        idempotency_key TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL UNIQUE REFERENCES sessions (id),
        workstream_start TEXT
      ) STRICT, WITHOUT ROWID
    `
  }),

  // The token that the agent process of a session last started with sends to
  // the MCP server (workstream-coordinator-core 0017). Only its SHA-256 is kept.
  "0010_mcp_tokens": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE mcp_tokens (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions (id),
        token_hash TEXT NOT NULL UNIQUE,
        issued_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID
    `
  }),

  // The checker (decision-review 0003). `checker_settings` has one row at
  // most: none means the defaults, off. `report_snapshots` holds a tree object
  // of a session's folder, written through an index of its own, at a point of
  // the session: `start`, or the id of a report it wrote. `tree` is NULL when
  // the snapshot could not be taken; `log_cursor` is the head of the session's
  // log at that point. `checker_runs` makes a session a checker, as it is
  // created: the report it checks, and the decisions it may judge, as JSON.
  // `attached` is set once the Coordinator has attached it as a checker:
  // until then no prompt of its runs. `check_id` is the check it wrote, once
  // it has. `pending_report` is the
  // report, as JSON, from when the checker is due until its session exists:
  // a start finds what a crash left (decision-review 0011). A prompt's key is
  // scoped to the session and to where it came from (`key_scope`): an event's
  // key never meets one of the engineer's prompts (0014).
  "0011_checker": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE checker_settings (
        id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        agent TEXT,
        model TEXT,
        rules TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE TABLE report_snapshots (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        point TEXT NOT NULL,
        tree TEXT,
        log_cursor INTEGER NOT NULL,
        pending_report TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, point)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      CREATE TABLE checker_runs (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions (id),
        report_id TEXT NOT NULL UNIQUE,
        reporting_session_id TEXT NOT NULL REFERENCES sessions (id),
        workstream_id TEXT NOT NULL,
        decision_ids TEXT NOT NULL,
        attached INTEGER NOT NULL DEFAULT 0 CHECK (attached IN (0, 1)),
        check_id TEXT
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      ALTER TABLE prompts ADD COLUMN key_scope TEXT NOT NULL DEFAULT 'prompt'
        CHECK (key_scope IN ('prompt', 'event'))
    `
    yield* sql`DROP INDEX prompts_idempotency_key`
    yield* sql`
      CREATE UNIQUE INDEX prompts_idempotency_key
        ON prompts (session_id, key_scope, idempotency_key)
        WHERE idempotency_key IS NOT NULL
    `
  }),

  // Turn checks keep earlier checker sessions readable. A decision tool call
  // records its workstream before writing. At turn end those candidates become
  // pending with their snapshot; the checker confirms the decisions in the log.
  "0012_turn_checks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE checker_runs RENAME TO report_checker_runs`
    yield* sql`
      CREATE TABLE checker_runs (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions (id),
        report_id TEXT UNIQUE,
        checked_turn INTEGER,
        reporting_session_id TEXT NOT NULL REFERENCES sessions (id),
        workstream_id TEXT NOT NULL,
        decision_ids TEXT NOT NULL,
        attached INTEGER NOT NULL DEFAULT 0 CHECK (attached IN (0, 1)),
        check_id TEXT,
        CHECK ((report_id IS NULL) != (checked_turn IS NULL)),
        UNIQUE (reporting_session_id, workstream_id, checked_turn)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      INSERT INTO checker_runs
        (session_id, report_id, reporting_session_id, workstream_id, decision_ids, attached, check_id)
      SELECT session_id, report_id, reporting_session_id, workstream_id, decision_ids, attached, check_id
      FROM report_checker_runs
    `
    yield* sql`DROP TABLE report_checker_runs`
    yield* sql`ALTER TABLE report_snapshots DROP COLUMN pending_report`
    yield* sql`ALTER TABLE report_snapshots RENAME TO checker_snapshots`
    yield* sql`
      CREATE TABLE decision_turns (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT NOT NULL,
        pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)),
        PRIMARY KEY (session_id, turn, workstream_id)
      ) STRICT, WITHOUT ROWID
    `
  })
})
