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

  // The checker (decision-review 0025, 0028). No settings row means it is off.
  // A snapshot holds a tree object (NULL if unavailable) and the log cursor
  // at session start or a turn boundary. A decision write records a candidate
  // workstream in `decision_turns`. Capture makes those candidates pending so
  // a restart can still check them. A run records the turn, workstream and
  // decisions the checker was given. It can run a prompt after attachment,
  // and `check_id` records what it wrote. Event and engineer prompt keys
  // have separate scopes (0014).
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
      CREATE TABLE checker_snapshots (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        point TEXT NOT NULL,
        tree TEXT,
        log_cursor INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, point)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      CREATE TABLE checker_runs (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions (id),
        checked_turn INTEGER NOT NULL,
        reporting_session_id TEXT NOT NULL REFERENCES sessions (id),
        workstream_id TEXT NOT NULL,
        decision_ids TEXT NOT NULL,
        attached INTEGER NOT NULL DEFAULT 0 CHECK (attached IN (0, 1)),
        check_id TEXT,
        UNIQUE (reporting_session_id, workstream_id, checked_turn)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      CREATE TABLE decision_turns (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT NOT NULL,
        pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)),
        PRIMARY KEY (session_id, turn, workstream_id)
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

  // The last event handled from the Coordinator's change log.
  "0012_coordinator_events": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE coordinator_events (
        id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
        cursor INTEGER NOT NULL CHECK (cursor >= 0)
      ) STRICT
    `
    yield* sql`INSERT INTO coordinator_events (id, cursor) VALUES (1, 0)`
  }),

  // Closed sessions are pending until the Coordinator confirms their closure.
  "0013_coordinator_closures": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE sessions ADD COLUMN closure_reported INTEGER NOT NULL DEFAULT 0
        CHECK (closure_reported IN (0, 1))
    `
    yield* sql`
      CREATE INDEX sessions_pending_closure ON sessions (id)
        WHERE closed_at IS NOT NULL AND closure_reported = 0
    `
  }),

  "0014_turn_evidence": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE checker_snapshots ADD COLUMN head TEXT`
    yield* sql`ALTER TABLE prompts ADD COLUMN dispatch_cursor INTEGER`
    yield* sql`
      CREATE TABLE evidence_pending (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT NOT NULL,
        late INTEGER NOT NULL CHECK (late IN (0, 1)),
        rebuilt INTEGER NOT NULL DEFAULT 0 CHECK (rebuilt IN (0, 1)),
        payload TEXT,
        PRIMARY KEY (session_id, turn, workstream_id)
      ) STRICT, WITHOUT ROWID
    `
  }),

  // Stale (evidence-pointers-jira 0003, 0010, 0011): the boundaries that
  // evidenced decisions, with the files their turns changed, and what later
  // turns touched of them, kept for the checker and the next prompt's notice.
  "0015_stale": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE decision_boundaries (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        PRIMARY KEY (session_id, turn, workstream_id)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      CREATE TABLE decision_boundary_files (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        path TEXT NOT NULL,
        PRIMARY KEY (session_id, turn, path)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`CREATE INDEX decision_boundaries_project ON decision_boundaries (project_id)`
    yield* sql`CREATE INDEX decision_boundary_files_path ON decision_boundary_files (path)`
    yield* sql`
      CREATE TABLE stale_touches (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_turn INTEGER NOT NULL,
        files TEXT NOT NULL,
        notice INTEGER NOT NULL CHECK (notice IN (0, 1)),
        check_due INTEGER NOT NULL CHECK (check_due IN (0, 1)),
        judged INTEGER NOT NULL DEFAULT 0 CHECK (judged IN (0, 1)),
        PRIMARY KEY (session_id, turn, workstream_id, source_session_id, source_turn)
      ) STRICT, WITHOUT ROWID
    `
    // The touches of a boundary, once its evidence is written.
    yield* sql`
      CREATE INDEX stale_touches_source
      ON stale_touches (source_session_id, source_turn, workstream_id)
    `
    yield* sql`ALTER TABLE checker_runs ADD COLUMN stale_ids TEXT NOT NULL DEFAULT '[]'`
    // The touches a checker was given, judged once it writes its check.
    yield* sql`ALTER TABLE checker_runs ADD COLUMN touches TEXT NOT NULL DEFAULT '[]'`
    // Whether a due check has decision writes of the turn's own, or only touches.
    yield* sql`
      ALTER TABLE decision_turns ADD COLUMN own INTEGER NOT NULL DEFAULT 1 CHECK (own IN (0, 1))
    `
  }),

  "0016_pointer_pending": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE pointer_baselines (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        refs TEXT NOT NULL
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      CREATE TABLE pointer_pending (
        sequence INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT,
        actions TEXT NOT NULL,
        next INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, turn)
      ) STRICT
    `
  }),

  "0017_workflows": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE prompts ADD COLUMN workflow_failure INTEGER NOT NULL DEFAULT 0`
    yield* sql`ALTER TABLE sessions ADD COLUMN workflow_origin TEXT`
    yield* sql`ALTER TABLE sessions ADD COLUMN workflow_workstream_start TEXT`
    yield* sql`CREATE UNIQUE INDEX workflow_sessions ON sessions (workflow_origin)
      WHERE workflow_origin IS NOT NULL`
    yield* sql`
      CREATE TABLE workflow_enablements (
        id TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        definition TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        operation INTEGER NOT NULL DEFAULT 0,
        followed INTEGER NOT NULL DEFAULT 0,
        request_key TEXT UNIQUE NOT NULL,
        request_version INTEGER NOT NULL,
        retiring INTEGER NOT NULL DEFAULT 0
      ) STRICT
    `
    yield* sql`
      CREATE UNIQUE INDEX workflow_live_enablements ON workflow_enablements (
        json_extract(value, '$.workflowId'), json_extract(value, '$.workstreamId')
      ) WHERE json_extract(value, '$.enabled') = 1
    `
    yield* sql`
      CREATE TABLE workflow_runs (
        id TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        definition TEXT NOT NULL,
        submitted INTEGER NOT NULL DEFAULT 0,
        cancelling INTEGER NOT NULL DEFAULT 0
      ) STRICT
    `
    yield* sql`
      CREATE TABLE workflow_steps (
        run_id TEXT NOT NULL REFERENCES workflow_runs (id),
        step_id TEXT NOT NULL,
        iteration INTEGER NOT NULL,
        value TEXT NOT NULL,
        wait TEXT,
        PRIMARY KEY (run_id, step_id, iteration)
      ) STRICT
    `
    yield* sql`
      CREATE TABLE workflow_run_updates (
        cursor INTEGER PRIMARY KEY,
        change TEXT NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE TRIGGER workflow_update_retention
      AFTER INSERT ON workflow_run_updates
      BEGIN
        DELETE FROM workflow_run_updates WHERE cursor <= NEW.cursor - 2048;
      END
    `
    yield* sql`
      CREATE TABLE workflow_event_cursor (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        cursor INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE TABLE workflow_state_writes (
        write_key TEXT PRIMARY KEY NOT NULL,
        workflow_id TEXT NOT NULL,
        item TEXT NOT NULL,
        state TEXT NOT NULL,
        status TEXT,
        at INTEGER NOT NULL,
        unmade_at INTEGER,
        ended_at INTEGER
      ) STRICT
    `
    yield* sql`CREATE INDEX workflow_state_writes_item ON workflow_state_writes (item)`
    yield* sql`
      CREATE TABLE workflow_decisions (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn INTEGER NOT NULL,
        workstream_id TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        PRIMARY KEY (session_id, turn, decision_id)
      ) STRICT
    `
    yield* sql`
      CREATE TABLE workflow_write_targets (
        key TEXT PRIMARY KEY NOT NULL,
        item TEXT NOT NULL,
        refusals INTEGER NOT NULL DEFAULT 0
      ) STRICT
    `
    yield* sql`
      CREATE TABLE workflow_write_hosts (
        host TEXT PRIMARY KEY NOT NULL,
        retry_at INTEGER NOT NULL,
        write_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE TABLE workflow_outside_writes (
        key TEXT PRIMARY KEY NOT NULL,
        pointer TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('pending', 'confirmed', 'recorded', 'refused')),
        sent_at INTEGER
      ) STRICT
    `
    yield* sql`
      CREATE INDEX workflow_pending_pointers ON workflow_outside_writes (key) WHERE phase = 'confirmed'
    `
  }),

  // What was handled of the Coordinator's change log, for each log apart by its
  // identity (team-coordinator 0004): the cursors of the two readers of its
  // events, and the closed sessions it has confirmed. What was kept so far is
  // of a log that had none, under an empty text.
  "0018_coordinator_logs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE coordinator_cursors (
        log_id TEXT NOT NULL,
        reader TEXT NOT NULL CHECK (reader IN ('sessions', 'workflows')),
        cursor INTEGER NOT NULL CHECK (cursor >= 0),
        PRIMARY KEY (log_id, reader)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      INSERT INTO coordinator_cursors (log_id, reader, cursor)
      SELECT '', 'sessions', cursor FROM coordinator_events
      UNION ALL SELECT '', 'workflows', cursor FROM workflow_event_cursor
    `
    yield* sql`DROP TABLE coordinator_events`
    yield* sql`DROP TABLE workflow_event_cursor`
    yield* sql`
      CREATE TABLE coordinator_closures (
        log_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions (id),
        PRIMARY KEY (log_id, session_id)
      ) STRICT, WITHOUT ROWID
    `
    yield* sql`
      INSERT INTO coordinator_closures (log_id, session_id)
      SELECT '', id FROM sessions WHERE closure_reported = 1
    `
    yield* sql`DROP INDEX sessions_pending_closure`
    yield* sql`ALTER TABLE sessions DROP COLUMN closure_reported`
    yield* sql`
      CREATE TABLE workflow_enablements_scoped (
        id TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        definition TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        operation INTEGER NOT NULL DEFAULT 0,
        followed INTEGER NOT NULL DEFAULT 0,
        request_key TEXT NOT NULL,
        request_version INTEGER NOT NULL,
        retiring INTEGER NOT NULL DEFAULT 0,
        coordinator_scope TEXT NOT NULL DEFAULT '',
        exported INTEGER NOT NULL DEFAULT 0,
        UNIQUE (coordinator_scope, request_key)
      ) STRICT
    `
    yield* sql`
      INSERT INTO workflow_enablements_scoped
        (rowid, id, value, definition, revision, operation, followed, request_key, request_version, retiring)
      SELECT rowid, id, value, definition, revision, operation, followed, request_key, request_version, retiring
      FROM workflow_enablements
    `
    yield* sql`DROP TABLE workflow_enablements`
    yield* sql`ALTER TABLE workflow_enablements_scoped RENAME TO workflow_enablements`
    yield* sql`ALTER TABLE workflow_run_updates ADD COLUMN coordinator_scope TEXT NOT NULL DEFAULT ''`
    yield* sql`ALTER TABLE workflow_runs ADD COLUMN coordinator_scope TEXT NOT NULL DEFAULT ''`
    yield* sql`ALTER TABLE workflow_outside_writes ADD COLUMN coordinator_scope TEXT NOT NULL DEFAULT ''`
    yield* sql`ALTER TABLE workflow_state_writes ADD COLUMN coordinator_scope TEXT NOT NULL DEFAULT ''`

    yield* sql`
      CREATE UNIQUE INDEX workflow_live_enablements ON workflow_enablements (
        coordinator_scope, json_extract(value, '$.workflowId'), json_extract(value, '$.workstreamId')
      ) WHERE json_extract(value, '$.enabled') = 1
    `
  })
})
