import { Schema } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { EntryId, IdempotencyKey, SessionId, WorkstreamId } from "./Ids.ts"
import { DisplayName, Timestamp } from "./Session.ts"

// Workstreams, their entries and the sessions in them, as the Workstream
// Coordinator keeps them (workstream-coordinator-core 0001, 0010).

// UTF-8 cannot hold an unpaired surrogate, so a TEXT column and the JSON in the
// change log would differ. Postgres cannot hold NUL in TEXT at all.
const noLoneSurrogate = /^[^\uD800-\uDFFF]*$/u
const wellFormed = Schema.makeFilter(
  (text: string) =>
    (noLoneSurrogate.test(text) && !text.includes("\u0000")) ||
    "Expected text with no unpaired surrogate and no NUL"
)

/** The most links on a workstream or a decision, and ids in a reference list. */
export const maxListLength = 100

/** The most UTF-16 code units in one text of an entry or a brief. */
export const maxTextLength = 100_000
export const maxWorkstreamTitleLength = 200
export const maxLinkTargetLength = 2048
export const maxLinkLabelLength = 200

/** Text that a person or an agent writes: Markdown, shown as untrusted. */
export const Markdown = Schema.String.check(wellFormed, Schema.isMaxLength(maxTextLength))
export const NonEmptyMarkdown = Markdown.check(Schema.isNonEmpty())

export const WorkstreamTitle = DisplayName.check(
  wellFormed,
  Schema.isMaxLength(maxWorkstreamTitleLength)
)

/** The name an agent writes under, as the Agent Manager gives it. */
export const AgentName = DisplayName.check(wellFormed, Schema.isMaxLength(200))

/**
 * An idempotency key for the Coordinator: the shared key, without NUL, which
 * Postgres cannot store.
 */
export const CoordinatorIdempotencyKey = IdempotencyKey.check(wellFormed)

/**
 * A link to the work something concerns: a URL, or a path in a repository.
 * Plain data: nothing is fetched (0001). A struct, so that a later version
 * can add to it.
 */
export const Link = Schema.Struct({
  target: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxLinkTargetLength)),
  label: Schema.optionalKey(Schema.String.check(wellFormed, Schema.isMaxLength(maxLinkLabelLength)))
})
export type Link = typeof Link.Type

export const Links = Schema.Array(Link).check(Schema.isMaxLength(maxListLength))

/** What a client may set a workstream's stage to. */
export const KnownWorkstreamStage = Schema.Literals(["backlog", "active", "done"])
export type KnownWorkstreamStage = typeof KnownWorkstreamStage.Type

/** Open: a client shows a stage that a later Coordinator adds. */
export const WorkstreamStage = openEnum(KnownWorkstreamStage.literals)
export type WorkstreamStage = typeof WorkstreamStage.Type

export const Workstream = Schema.Struct({
  id: WorkstreamId,
  title: WorkstreamTitle,
  brief: Markdown,
  stage: WorkstreamStage,
  links: Links,
  createdAt: Timestamp,
  updatedAt: Timestamp
})
export type Workstream = typeof Workstream.Type

/** Who wrote an entry. The engineer is a person; an agent is named by its kind. */
export const Author = Schema.Struct({
  type: openEnum(["person", "agent"]),
  name: DisplayName.check(wellFormed)
})
export type Author = typeof Author.Type

export const Turn = Schema.Int.check(Schema.isGreaterThan(0))

/** The session, and its turn, that an entry was written in. */
export const EntrySession = Schema.Struct({ id: SessionId, turn: Turn })
export type EntrySession = typeof EntrySession.Type

const distinct = Schema.makeFilter(
  (ids: ReadonlyArray<string>) => new Set(ids).size === ids.length || "Expected distinct ids"
)

const Note = Schema.Struct({ type: Schema.Literal("note"), text: NonEmptyMarkdown })
const Report = Schema.Struct({ type: Schema.Literal("report"), text: NonEmptyMarkdown })

const KnownAuthority = Schema.Literals(["instructed", "externally-informed", "own-call"])
const knownAuthorities = new Set<string>(KnownAuthority.literals)

const decisionFields = {
  type: Schema.Literal("decision"),
  choice: NonEmptyMarkdown,
  optionsRejected: Markdown,
  rationale: NonEmptyMarkdown,
  // How far the source of an externally informed decision is trusted.
  sourceTrust: Schema.optionalKey(Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(200))),
  needsReview: Schema.Boolean,
  supersedes: Schema.Array(EntryId).check(distinct, Schema.isMaxLength(maxListLength)),
  links: Links
}

const trustedSource = Schema.makeFilter(
  ({ authority, sourceTrust }: { readonly authority: string; readonly sourceTrust?: string }) =>
    sourceTrust === undefined ||
    // An authority from a later version may carry what that version allows.
    !knownAuthorities.has(authority) ||
    authority === "externally-informed" ||
    "Only an externally informed decision has a source trust"
)

const Decision = Schema.Struct({
  ...decisionFields,
  authority: openEnum(KnownAuthority.literals)
}).check(trustedSource)
const NewDecision = Schema.Struct({ ...decisionFields, authority: KnownAuthority }).check(
  trustedSource
)

const KnownVerdict = Schema.Literals(["approve", "dispute"])

const reviewFields = {
  type: Schema.Literal("review"),
  targets: Schema.NonEmptyArray(EntryId).check(distinct, Schema.isMaxLength(maxListLength)),
  text: Markdown
}
const Review = Schema.Struct({ ...reviewFields, verdict: openEnum(KnownVerdict.literals) })
const NewReview = Schema.Struct({ ...reviewFields, verdict: KnownVerdict })

const KnownEntryBody = Schema.Union([Note, Report, Decision, Review])

/**
 * What an entry says, by kind. Open (agent-manager-core 0011): a kind that a
 * later Coordinator adds decodes to `unknown`, which a client skips. Within a
 * known kind, the authority and the verdict are open too.
 */
export const EntryBody = Schema.Union([
  KnownEntryBody,
  unknownType(KnownEntryBody.members.map((body) => body.fields.type.literal))
])
export type EntryBody = typeof EntryBody.Type

/** A decision as it is read. */
export type DecisionBody = Extract<EntryBody, { readonly type: "decision" }>
/** A review as it is read. */
export type ReviewBody = Extract<EntryBody, { readonly type: "review" }>

/** What the engineer writes: a note, a decision, or a review of decisions. */
export const PersonEntryInput = Schema.Union([Note, NewDecision, NewReview])
export type PersonEntryInput = typeof PersonEntryInput.Type

/** What an agent writes, through the Agent Manager (0003): never a review. */
export const AgentEntryInput = Schema.Union([Note, Report, NewDecision])
export type AgentEntryInput = typeof AgentEntryInput.Type

/**
 * An entry in a workstream's log. It never changes: a correction is a later
 * entry. `recordedBy` names who wrote it down for its author, as when an agent
 * transcribes the engineer's words.
 */
export const Entry = Schema.Struct({
  id: EntryId,
  workstreamId: WorkstreamId,
  author: Author,
  recordedBy: Schema.optionalKey(Author),
  session: Schema.optionalKey(EntrySession),
  createdAt: Timestamp,
  body: EntryBody
})
export type Entry = typeof Entry.Type

/** A session in a workstream. A session is in at most one at a time. */
export const Attachment = Schema.Struct({
  sessionId: SessionId,
  workstreamId: WorkstreamId,
  attachedAt: Timestamp
})
export type Attachment = typeof Attachment.Type

const KnownChange = Schema.Union([
  // A workstream was created or edited: it as it is now.
  Schema.Struct({ type: Schema.Literal("workstream"), workstream: Workstream }),
  Schema.Struct({ type: Schema.Literal("entry"), entry: Entry }),
  // Attached, or moved from another workstream.
  Schema.Struct({
    type: Schema.Literal("session_attached"),
    attachment: Attachment,
    movedFrom: Schema.optionalKey(WorkstreamId)
  }),
  Schema.Struct({
    type: Schema.Literal("session_detached"),
    sessionId: SessionId,
    workstreamId: WorkstreamId
  })
])

/**
 * One change to what the Coordinator holds. The log of them is the whole
 * record: a client that reads it from the start needs no other call to have
 * every workstream, entry and attachment. Open, as `SessionUpdate` is.
 */
export const Change = Schema.Union([
  KnownChange,
  unknownType(KnownChange.members.map((change) => change.fields.type.literal))
])
export type Change = typeof Change.Type

/** Cursors start at one and have no gaps, across the whole Coordinator. */
export const ChangeCursor = Schema.Int.check(Schema.isGreaterThan(0))

export const ChangeEnvelope = Schema.Struct({
  cursor: ChangeCursor,
  timestamp: Timestamp,
  change: Change
})
export type ChangeEnvelope = typeof ChangeEnvelope.Type

export const ChangeRange = Schema.Struct({
  afterCursor: Schema.optionalKey(Schema.Natural),
  limit: Schema.Int.check(Schema.isGreaterThan(0))
})
export type ChangeRange = typeof ChangeRange.Type

export const ChangePage = Schema.Struct({
  changes: Schema.Array(ChangeEnvelope),
  headCursor: Schema.Natural
})
export type ChangePage = typeof ChangePage.Type
