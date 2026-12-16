import { Effect } from "effect"
import { Migrator, SqlClient } from "effect/sql"

/**
 * The Agent Manager's schema migrations, run in id order on startup, all in
 * one transaction. They only go forward (decision 0020): never edit one that
 * has shipped, add the next id instead, as `"0006_<name>": Effect.gen(…)`.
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
  })
})
