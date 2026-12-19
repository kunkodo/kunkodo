import { Schema } from "effect"
import { unknownType } from "./Extensible.ts"
import { Session } from "./Session.ts"
import { SessionWorkstreamStart } from "./SessionCreation.ts"

/**
 * What a list of sessions shows of one: the session, and how many permission and question
 * requests wait for an answer. `headCursor` is the log's head when this was
 * read. It moves on without a new summary: output alone does not send one.
 */
export const SessionSummary = Schema.Struct({
  ...Session.fields,
  pendingPermissions: Schema.Natural,
  // Count requests, even when one asks several questions.
  pendingQuestions: Schema.Natural,
  // How putting the session in the workstream chosen at its start went, as
  // `CreateSession` answers it, kept with the session: `unconfirmed` while the
  // attempt is still under way and after one cut off. Absent when no
  // workstream was chosen, and from an older Agent Manager. Never the
  // session's current workstream, which the Coordinator holds (0016).
  workstreamStart: Schema.optionalKey(SessionWorkstreamStart)
})
export type SessionSummary = typeof SessionSummary.Type

/**
 * A position in the list of one Agent Manager's sessions. Every change to a
 * summary gives its session the next revision, across all sessions. The store
 * id names the database the revisions count in: a cursor from another one, as
 * after the data directory was replaced, starts from the beginning.
 */
export const SessionListCursor = Schema.Struct({
  storeId: Schema.NonEmptyString,
  revision: Schema.Natural
})
export type SessionListCursor = typeof SessionListCursor.Type

const KnownListUpdate = Schema.Union([
  // The session as it is now, which replaces what the client has of it. A
  // session that changed several times since the cursor comes once.
  Schema.Struct({
    type: Schema.Literal("session"),
    revision: Schema.Int.check(Schema.isGreaterThan(0)),
    session: SessionSummary
  }),
  // Sent once: the client has been sent the list as it was when the stream
  // began, up to the cursor, and what follows is live. With `snapshot`, that
  // was every session there is, so a client drops any other that it still
  // holds. A session that changed while the client caught up can come only
  // after this: one that was dropped for it is back at once.
  Schema.Struct({
    type: Schema.Literal("caught_up"),
    cursor: SessionListCursor,
    snapshot: Schema.Boolean
  })
])

/** Clients skip `unknown`, as they do in a session's own updates. */
export const SessionListUpdate = Schema.Union([
  ...KnownListUpdate.members,
  unknownType(KnownListUpdate.members.map((update) => update.fields.type.literal))
])
export type SessionListUpdate = typeof SessionListUpdate.Type
