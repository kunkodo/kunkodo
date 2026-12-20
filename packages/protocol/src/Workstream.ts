import { Schema, SchemaGetter } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import {
  forgeItemOf,
  isWebAddress,
  knownLinkKinds,
  legacyLinkKind,
  maxForgeRepoLength,
  recogniseLink
} from "./LinkRecognition.ts"
import { EntryId, IdempotencyKey, SessionId, WorkstreamId } from "./Ids.ts"
import { DisplayName, Timestamp, Turn } from "./Session.ts"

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
export const maxLinkKindLength = 100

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
 * What a link is to: a web address (`url`), a path in a repository (`path`),
 * a Kunkodo workstream or entry by its id, or a pull request, issue or commit
 * at a forge. Open (agent-manager-core 0011): a client shows a kind that a
 * later version adds as its target and label.
 */
export const KnownLinkKind = Schema.Literals(knownLinkKinds)
export type KnownLinkKind = typeof KnownLinkKind.Type
export const LinkKind = openEnum(knownLinkKinds).check(
  wellFormed,
  Schema.isMaxLength(maxLinkKindLength)
)
export type LinkKind = typeof LinkKind.Type

/** Open: a later version may recognise another forge. */
export const ForgeProvider = openEnum(["github", "gitea"])

/**
 * The item at a forge that a link names, as read from its address: the
 * repository as `owner/name`, and the number of a pull request or issue, or
 * the sha of a commit. Never set by a client: the Coordinator reads it from
 * the target (`LinkInput`).
 */
export const ForgeItem = Schema.Struct({
  provider: ForgeProvider,
  repo: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxForgeRepoLength)),
  number: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  sha: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/)))
})
export type ForgeItem = typeof ForgeItem.Type

const linkFields = {
  target: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxLinkTargetLength)),
  label: Schema.optionalKey(Schema.String.check(wellFormed, Schema.isMaxLength(maxLinkLabelLength)))
}

const LinkType = Schema.Struct({
  kind: LinkKind,
  ...linkFields,
  forge: Schema.optionalKey(ForgeItem)
})

/**
 * A link to the work something concerns (0026). Plain data: nothing is
 * fetched (0001). One struct for every kind, so that a client reads the
 * target and label of a kind it does not know, and drops only fields it does
 * not know. A link written before links had a kind reads as a `url` or a
 * `path` (`legacyLinkKind`), and is written back with it.
 *
 * Read leniently: `forge` is there when the Coordinator recognised the item,
 * and a client falls back to the target without it.
 */
export const Link = Schema.Struct({
  kind: Schema.optionalKey(LinkKind),
  ...linkFields,
  forge: Schema.optionalKey(ForgeItem)
}).pipe(
  Schema.decodeTo(LinkType, {
    decode: SchemaGetter.transform(({ kind, ...link }) => ({
      ...link,
      kind: kind ?? legacyLinkKind(link.target)
    })),
    encode: SchemaGetter.transform((link) => link)
  })
)
export type Link = typeof Link.Type

export const Links = Schema.Array(Link).check(Schema.isMaxLength(maxListLength))

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const targetFitsKind = Schema.makeFilter(
  ({ kind, target }: { readonly kind?: string; readonly target: string }) => {
    switch (kind) {
      case "url":
      case "pull-request":
      case "issue":
      case "commit":
        return (
          isWebAddress(target) || `The target of a link of kind ${kind} is an http or https address`
        )
      case "workstream":
      case "entry":
        return uuidV7.test(target) || `The target of a link of kind ${kind} is the ${kind}'s id`
      default:
        return true
    }
  }
)

/**
 * A link as it is written. A kind left out is a `url` or a `path`, as before
 * links had one: a writer that wants a forge item recognised says so, or
 * calls `makeLink`, which recognises one. Its forge item is read from its
 * target, here, so a client cannot give one that disagrees with it, and a
 * client that drops it loses nothing. A kind this version does not know is
 * kept as it is, with no forge item: a client may write back the links of a
 * newer Coordinator that it read.
 */
export const LinkInput = Schema.Struct({
  kind: Schema.optionalKey(LinkKind),
  ...linkFields
})
  .check(targetFitsKind)
  .pipe(
    Schema.decodeTo(LinkType, {
      decode: SchemaGetter.transform(({ kind, ...link }) => {
        const resolved = kind ?? legacyLinkKind(link.target)
        const forge = forgeItemOf(resolved, link.target)
        return { ...link, kind: resolved, ...(forge === undefined ? {} : { forge }) }
      }),
      encode: SchemaGetter.transform(({ forge: _forge, ...link }) => link)
    })
  )

export const LinkInputs = Schema.Array(LinkInput).check(Schema.isMaxLength(maxListLength))

/**
 * A link from what a writer has: a kind given is kept; with none, the target
 * is recognised (`recogniseLink`), so a GitHub or Gitea pull request, issue or
 * commit address becomes that item.
 */
export const makeLink = (input: {
  readonly target: string
  readonly label?: string | undefined
  readonly kind?: string | undefined
}): Link => {
  const kind = input.kind ?? recogniseLink(input.target).kind
  const forge = forgeItemOf(kind, input.target)
  return {
    kind,
    target: input.target,
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(forge === undefined ? {} : { forge })
  }
}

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
  supersedes: Schema.Array(EntryId).check(distinct, Schema.isMaxLength(maxListLength))
}

const unexpectedSourceTrust = ({
  authority,
  sourceTrust
}: {
  readonly authority: string
  readonly sourceTrust?: string
}) =>
  sourceTrust !== undefined &&
  // An authority from a later version may carry what that version allows.
  knownAuthorities.has(authority) &&
  authority !== "externally-informed"
    ? "Only an externally informed decision has a source trust"
    : undefined

const Decision = Schema.Struct({
  ...decisionFields,
  authority: openEnum(KnownAuthority.literals),
  links: Links
}).check(Schema.makeFilter(unexpectedSourceTrust))
export const sourceTrustRequired = "Say how far the source is trusted. “Unverified” is acceptable."

export const decisionSourceTrustProblem = (decision: {
  readonly authority: string
  readonly sourceTrust?: string
}) =>
  decision.authority === "externally-informed" && !decision.sourceTrust?.trim()
    ? sourceTrustRequired
    : unexpectedSourceTrust(decision)

const NewDecision = Schema.Struct({
  ...decisionFields,
  authority: KnownAuthority,
  // Allow the conditional rule to give the same message for a missing or blank value.
  sourceTrust: Schema.optionalKey(Schema.String.check(wellFormed, Schema.isMaxLength(200))),
  links: LinkInputs
}).check(
  Schema.makeFilter((decision) => {
    const issue = decisionSourceTrustProblem(decision)
    return issue === undefined ? undefined : { path: ["sourceTrust"], issue }
  })
)

const KnownVerdict = Schema.Literals(["approve", "dispute"])

const reviewFields = {
  type: Schema.Literal("review"),
  targets: Schema.NonEmptyArray(EntryId).check(distinct, Schema.isMaxLength(maxListLength)),
  text: Markdown
}
const Review = Schema.Struct({ ...reviewFields, verdict: openEnum(KnownVerdict.literals) })
const NewReview = Schema.Struct({ ...reviewFields, verdict: KnownVerdict })

const KnownCheckResult = Schema.Literals(["corroborated", "unsupported"])
const checkResultFields = {
  decisionId: EntryId,
  reason: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(500))
}
const checkFields = {
  type: Schema.Literal("check"),
  undeclared: Markdown
}
const distinctDecisions = Schema.makeFilter(
  (results: ReadonlyArray<{ readonly decisionId: EntryId }>) =>
    new Set(results.map(({ decisionId }) => decisionId)).size === results.length ||
    "Expected distinct decision ids"
)
const Check = Schema.Struct({
  ...checkFields,
  checkedTurn: Schema.optionalKey(EntrySession),
  reportId: Schema.optionalKey(EntryId),
  results: Schema.Array(
    Schema.Struct({ ...checkResultFields, result: openEnum(KnownCheckResult.literals) })
  ).check(distinctDecisions, Schema.isMaxLength(maxListLength))
}).check(
  Schema.makeFilter(
    ({ checkedTurn, reportId }) =>
      checkedTurn !== undefined || reportId !== undefined || "Expected a checked turn or report"
  )
)

/** What a checker writes, through the Agent Manager's dedicated call. */
const CheckWrite = Schema.Struct({
  ...checkFields,
  results: Schema.Array(Schema.Struct({ ...checkResultFields, result: KnownCheckResult })).check(
    distinctDecisions,
    Schema.isMaxLength(maxListLength)
  )
})
// Old managers still write report checks. New managers name the turn instead.
export const CheckEntryInput = Schema.Union([
  CheckWrite.mapFields((fields) => ({ ...fields, checkedTurn: EntrySession })),
  CheckWrite.mapFields((fields) => ({ ...fields, reportId: EntryId }))
])
export type CheckEntryInput = typeof CheckEntryInput.Type

const KnownEntryBody = Schema.Union([Note, Report, Decision, Review, Check])

/**
 * What an entry says, by kind. Open (agent-manager-core 0011): a kind that a
 * later Coordinator adds decodes to `unknown`, which a client skips. Within a
 * known kind, the authority, review verdict and check result are open too.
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
/** A check as it is read. */
export type CheckBody = Extract<EntryBody, { readonly type: "check" }>

/** What the engineer writes: a note, a decision, or a review of decisions. */
export const PersonEntryInput = Schema.Union([Note, NewDecision, NewReview])
export type PersonEntryInput = typeof PersonEntryInput.Type

/** What an ordinary agent writes, through the Agent Manager. */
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
