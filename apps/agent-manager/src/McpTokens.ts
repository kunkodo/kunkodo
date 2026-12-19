import { AgentKind, SessionId, type StoreError, Timestamp } from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { SqlClient, SqlSchema } from "effect/sql"
import { createHash } from "node:crypto"
import { storeFailures } from "./StoreFailure.ts"

/** The session that an agent's token belongs to, while that session is open. */
export interface McpCallerSession {
  readonly sessionId: SessionId
  readonly agent: AgentKind
}

/** A token is 32 random bytes, written as 43 characters of base64url. */
const tokenBytes = 32

const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex")

/**
 * The tokens that agents send to the MCP server, in the Agent Manager's
 * database (workstream-coordinator-core 0017).
 *
 * Each agent process of a session gets a new token as it starts, which
 * replaces the one before: that process has been ended by then, since a
 * session opens one only after `endLeftovers`. Only the token's SHA-256 is
 * stored, so the database alone opens nothing. A token outlives a restart of
 * the Agent Manager, and stops working the moment its session is closed.
 */
export class McpTokens extends Context.Service<
  McpTokens,
  {
    /** A new token for the session's next agent process, in place of the last one. */
    issue(sessionId: SessionId): Effect.Effect<Redacted.Redacted<string>, StoreError>
    /** The open session whose agent was given the token, if any. */
    callerOf(token: string): Effect.Effect<Option.Option<McpCallerSession>, StoreError>
    /**
     * The session's turn, as entries are stamped with it: how many of its
     * prompts have been handed to its agent. Zero before the first.
     */
    turnOf(sessionId: SessionId): Effect.Effect<number, StoreError>
  }
>()("kunkodo/agent-manager/McpTokens") {
  /** Needs a `SecureRandom`, which `layer` provides. */
  static readonly layerNoDeps = Layer.effect(
    McpTokens,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const random = yield* SecureRandom.SecureRandom

      const store = SqlSchema.void({
        Request: Schema.Struct({ sessionId: SessionId, hash: Schema.String, at: Timestamp }),
        execute: ({ sessionId, hash, at }) =>
          sql`
            INSERT INTO mcp_tokens (session_id, token_hash, issued_at)
            VALUES (${sessionId}, ${hash}, ${at})
            ON CONFLICT (session_id) DO UPDATE
              SET token_hash = excluded.token_hash, issued_at = excluded.issued_at
          `
      })

      const find = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ sessionId: SessionId, agent: AgentKind }),
        execute: (hash) =>
          sql`
            SELECT t.session_id AS "sessionId", s.agent AS agent
            FROM mcp_tokens t JOIN sessions s ON s.id = t.session_id
            WHERE t.token_hash = ${hash} AND s.closed_at IS NULL
          `
      })

      const turns = SqlSchema.findOne({
        Request: SessionId,
        Result: Schema.Struct({ turns: Schema.Int }),
        execute: (sessionId) =>
          sql`
            SELECT COUNT(*) AS turns FROM prompts
            WHERE session_id = ${sessionId} AND dispatched_at IS NOT NULL
          `
      })

      const issue = Effect.fn("McpTokens.issue")(
        function* (sessionId: SessionId) {
          const token = Buffer.from(yield* random.randomBytes(tokenBytes)).toString("base64url")
          yield* store({ sessionId, hash: hashOf(token), at: yield* Clock.currentTimeMillis })
          return Redacted.make(token)
        },
        Effect.catchTags(storeFailures("McpTokens.issue"))
      )

      const callerOf = Effect.fn("McpTokens.callerOf")(
        function* (token: string) {
          return yield* find(hashOf(token))
        },
        Effect.catchTags(storeFailures("McpTokens.callerOf"))
      )

      const turnOf = Effect.fn("McpTokens.turnOf")(
        function* (sessionId: SessionId) {
          return (yield* turns(sessionId)).turns
        },
        // A count always has its row.
        Effect.catchTag("NoSuchElementError", Effect.die),
        Effect.catchTags(storeFailures("McpTokens.turnOf"))
      )

      return McpTokens.of({ issue, callerOf, turnOf })
    })
  )

  static readonly layer = McpTokens.layerNoDeps.pipe(Layer.provide(SecureRandom.layerWebCrypto))
}
