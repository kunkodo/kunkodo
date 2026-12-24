import { Schema, SchemaGetter } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import {
  anyJiraSite,
  forgeItemOf,
  isForgeLinkKind,
  isWebAddress,
  type JiraSites,
  knownLinkKinds,
  legacyLinkKind,
  maxForgeRepoLength,
  noJiraSites,
  recogniseLink
} from "./LinkRecognition.ts"
import {
  EntryId,
  IdempotencyKey,
  MachineId,
  ManagerId,
  MemberId,
  ProjectId,
  SessionId,
  ToolCallId,
  WorkflowId,
  WorkflowRunId,
  WorkflowStepId,
  WorkstreamId
} from "./Ids.ts"
import { DisplayName, Timestamp, Turn } from "./Session.ts"

// Workstreams, their entries and the sessions in them, as the Workstream
// Coordinator keeps them (workstream-coordinator-core 0001, 0010).

// UTF-8 cannot hold an unpaired surrogate, so a TEXT column and the JSON in the
// change log would differ. Postgres cannot hold NUL in TEXT at all.
const noLoneSurrogate = /^[^\uD800-\uDFFF]*$/u
export const wellFormed = Schema.makeFilter(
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

export const maxWorkflowNameLength = 100

/** A workflow's name (workflows 0002): on one line, with no space around it. */
export const WorkflowName = Schema.NonEmptyString.check(
  wellFormed,
  Schema.isMaxLength(maxWorkflowNameLength),
  Schema.makeFilter(
    (name: string) =>
      (name === name.trim() && !/[\r\n]/.test(name)) ||
      "Expected one line with no space before or after it"
  )
)

/** Versions of a workflow count from one. */
export const WorkflowVersionNumber = Schema.Int.check(Schema.isGreaterThan(0))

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

/**
 * GitHub, a Gitea, or a Jira site (evidence-pointers-jira 0014). Open: a
 * later version may recognise another forge.
 */
export const ForgeProvider = openEnum(["github", "gitea", "jira"])

/**
 * The item at a forge that a link names, as read from its address: the
 * repository as `owner/name`, and the number of a pull request or issue, or
 * the sha of a commit; for a Jira issue, its project's key and its number.
 * Never set by a client: the Coordinator reads it from the target
 * (`LinkInput`, and `recogniseLinksAt` with the Jira sites it knows).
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

/**
 * The links as the Coordinator keeps them at a write: each of a forge kind
 * read again from its target with the Jira sites the engineer added
 * (evidence-pointers-jira 0013), whatever `LinkInput` read without them, so
 * that the item kept is the one the Coordinator follows and polls; none when
 * the target is not an item of that kind with these sites. A kind given is
 * kept, as `LinkInput` keeps it: a `url` at a site stays a `url`.
 */
export const recogniseLinksAt = (
  links: ReadonlyArray<Link>,
  sites: JiraSites
): ReadonlyArray<Link> =>
  links.map((link) => {
    if (!isForgeLinkKind(link.kind)) return link
    const { forge: _read, ...rest } = link
    const forge = forgeItemOf(link.kind, link.target, sites)
    return forge === undefined ? rest : { ...rest, forge }
  })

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

/**
 * Who wrote an entry. The engineer is a person; an agent is named by its kind;
 * and what a workflow's run did is the workflow's, by its name (workflows 0010).
 */
export const Author = Schema.Struct({
  type: openEnum(["person", "agent", "workflow"]),
  name: DisplayName.check(wellFormed),
  memberId: Schema.optionalKey(MemberId)
})
export type Author = typeof Author.Type

/** A member, as a record names one besides its author: with their name as it was then. */
export const NamedMember = Schema.Struct({ id: MemberId, name: AgentName })
export type NamedMember = typeof NamedMember.Type

/** The session, and its turn, that an entry was written in. */
export const EntrySession = Schema.Struct({ id: SessionId, turn: Turn })
export type EntrySession = typeof EntrySession.Type

/**
 * The session and turn an entry was written in, as the Agent Manager stamps
 * them on an agent's write. `unvouchedEvent` is set when a prompt of that
 * turn held an event from an unvouched author (events-integrations 0005): a
 * decision written then needs review (`deriveDecisionStates`). The agent
 * never sets it; an older Coordinator or client drops it.
 */
export const EntrySessionStamp = Schema.Struct({
  ...EntrySession.fields,
  unvouchedEvent: Schema.optionalKey(Schema.Boolean)
})
export type EntrySessionStamp = typeof EntrySessionStamp.Type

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
const checkReason = Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(500))
const checkResultFields = { decisionId: EntryId, reason: checkReason }
const checkFields = {
  type: Schema.Literal("check"),
  checkedTurn: EntrySession,
  undeclared: Markdown
}
const distinctDecisions = Schema.makeFilter(
  (results: ReadonlyArray<{ readonly decisionId: EntryId }>) =>
    new Set(results.map(({ decisionId }) => decisionId)).size === results.length ||
    "Expected distinct decision ids"
)

/**
 * The checker's verdict on an approved decision whose evidence the checked
 * turn touched (evidence-pointers-jira 0003): `upended`, the choice it
 * records no longer holds, which makes it `stale`; or `holds`.
 */
export const knownStaleVerdicts = ["upended", "holds"] as const
const KnownStaleVerdict = Schema.Literals(knownStaleVerdicts)

const staleVerdict = <Verdict extends Schema.Top>(verdict: Verdict) =>
  Schema.Struct({ decisionId: EntryId, verdict, reason: checkReason })

/**
 * A check as it is read. `stale` is absent from a check written before
 * verdicts, or with none; its verdict is open, as a result is.
 */
const Check = Schema.Struct({
  ...checkFields,
  results: Schema.Array(
    Schema.Struct({ ...checkResultFields, result: openEnum(KnownCheckResult.literals) })
  ).check(distinctDecisions, Schema.isMaxLength(maxListLength)),
  stale: Schema.optionalKey(
    Schema.Array(staleVerdict(openEnum(knownStaleVerdicts))).check(
      distinctDecisions,
      Schema.isMaxLength(maxListLength)
    )
  )
})

/**
 * What a checker writes, through the Agent Manager's dedicated call: a result
 * for each decision the checked turns wrote, and a verdict for each approved
 * decision it was given because the turn touched its evidence. A turn that
 * wrote no decision has no results, only verdicts. A check with no verdicts
 * leaves `stale` out.
 */
export const CheckEntryInput = Schema.Struct({
  ...checkFields,
  results: Schema.Array(Schema.Struct({ ...checkResultFields, result: KnownCheckResult })).check(
    distinctDecisions,
    Schema.isMaxLength(maxListLength)
  ),
  stale: Schema.optionalKey(
    Schema.Array(staleVerdict(KnownStaleVerdict)).check(
      distinctDecisions,
      Schema.isMaxLength(maxListLength)
    )
  )
})
export type CheckEntryInput = typeof CheckEntryInput.Type

// Evidence (evidence-pointers-jira 0002): what the Agent Manager saw a turn
// that wrote decisions do. Every list and text is bounded, so that the
// largest evidence entry still fits in one change of the log
// (`ChangeLog.test.ts`); what did not fit is left out, and `cut` says so.

/** The most files, commits, test runs and hunks one evidence entry lists. */
export const maxEvidenceFiles = 500
export const maxEvidenceCommits = 100
export const maxEvidenceTests = 100
export const maxEvidenceHunks = 2000
/** The most hunks of one file. */
export const maxEvidenceFileHunks = 100
/** The most UTF-16 code units in a file's path. A longer path is left out. */
export const maxEvidencePathLength = 300
/** The patch text: the checker's own bound (decision-review 0011). */
export const maxEvidenceDiffLength = 200_000
export const maxEvidenceSubjectLength = 200
export const maxTestCommandLength = 500
export const maxToolCallIdLength = 200

const EvidencePath = Schema.NonEmptyString.check(
  wellFormed,
  Schema.isMaxLength(maxEvidencePathLength)
)

/** How git changed a file. Open when read. */
export const knownFileChanges = [
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "type_changed"
] as const

/** A hunk of a file's diff, by its lines before and after, as git numbers them. */
export const EvidenceHunk = Schema.Struct({
  oldStart: Schema.Natural,
  oldLines: Schema.Natural,
  newStart: Schema.Natural,
  newLines: Schema.Natural
})
export type EvidenceHunk = typeof EvidenceHunk.Type

const evidenceFileFields = <Status extends Schema.Top>(status: Status) => ({
  path: EvidencePath,
  // Where a renamed or copied file came from.
  previousPath: Schema.optionalKey(EvidencePath),
  status,
  // Lines added and removed; both 0 for a binary file.
  added: Schema.Natural,
  removed: Schema.Natural,
  binary: Schema.optionalKey(Schema.Boolean)
})

const evidenceFile = <Status extends Schema.Top>(status: Status) =>
  Schema.Struct({
    ...evidenceFileFields(status),
    hunks: Schema.Array(EvidenceHunk).check(Schema.isMaxLength(maxEvidenceFileHunks))
  })

export const EvidenceCommit = Schema.Struct({
  sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/)),
  subject: Schema.String.check(wellFormed, Schema.isMaxLength(maxEvidenceSubjectLength))
})
export type EvidenceCommit = typeof EvidenceCommit.Type

/** A test run's outcome: Codex gives the exit code, Claude whether the call failed. */
export const knownTestResults = ["passed", "failed", "unknown"] as const

const ToolCallReference = ToolCallId.check(wellFormed, Schema.isMaxLength(maxToolCallIdLength))

const testRun = <Result extends Schema.Top>(result: Result) =>
  Schema.Struct({
    command: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxTestCommandLength)),
    result,
    toolCallId: ToolCallReference
  })

/** Where the turn is in its session's log, on the machine that ran it. */
export const TranscriptSpan = Schema.Struct({
  fromCursor: Schema.Natural,
  toCursor: Schema.Natural
}).check(
  Schema.makeFilter(
    ({ fromCursor, toCursor }) =>
      fromCursor <= toCursor || "Expected a span that does not end before it starts"
  )
)
export type TranscriptSpan = typeof TranscriptSpan.Type

const totalHunks = Schema.makeFilter(
  ({ files }: { readonly files: ReadonlyArray<{ readonly hunks: ReadonlyArray<unknown> }> }) =>
    files.reduce((sum, { hunks }) => sum + hunks.length, 0) <= maxEvidenceHunks || {
      path: ["files"],
      issue: `Expected at most ${maxEvidenceHunks} hunks in all`
    }
)

// At least one decision, and each in one list only (0007).
const evidenceDecisions = Schema.makeFilter(
  ({
    decisions,
    lateDecisions
  }: {
    readonly decisions: ReadonlyArray<EntryId>
    readonly lateDecisions: ReadonlyArray<EntryId>
  }) => {
    const all = [...decisions, ...lateDecisions]
    if (all.length === 0) return { path: ["decisions"], issue: "Expected at least one decision" }
    return new Set(all).size === all.length
      ? undefined
      : { path: ["lateDecisions"], issue: "Expected a decision in only one list" }
  }
)

/** Evidence's fields but its patch, with the files given. */
const evidenceOutlineFields = <File extends Schema.Top, Result extends Schema.Top>(
  file: File,
  result: Result
) => ({
  type: Schema.Literal("evidence"),
  /** The turn it covers: the session's, as the entry's `session` names it. */
  turn: EntrySession,
  /**
   * Every decision the session wrote in that workstream in that turn: the
   * Coordinator takes nothing less and nothing more, and one evidence entry
   * per turn. A turn with more than the list holds gets none.
   */
  decisions: Schema.Array(EntryId).check(distinct, Schema.isMaxLength(maxListLength)),
  /**
   * Decisions the session wrote in an earlier turn, after that turn's
   * boundary was captured (decision-review 0028), that no evidence lists
   * yet: this boundary is their evidence, and says so. A decision is in one
   * evidence entry at most, ever.
   */
  lateDecisions: Schema.Array(EntryId).check(distinct, Schema.isMaxLength(maxListLength)),
  /**
   * The Agent Manager's project the session works in, so that the files of
   * two entries are compared only within one repository.
   */
  project: ProjectId,
  /** The commits from HEAD at the previous boundary to HEAD at this one. */
  commits: Schema.Array(EvidenceCommit).check(Schema.isMaxLength(maxEvidenceCommits)),
  files: Schema.Array(file).check(Schema.isMaxLength(maxEvidenceFiles)),
  /** Whether the patch, the files, their hunks or the commits were cut to their bounds. */
  cut: Schema.Boolean,
  tests: Schema.Array(testRun(result)).check(Schema.isMaxLength(maxEvidenceTests)),
  span: TranscriptSpan
})

const evidence = <Status extends Schema.Top, Result extends Schema.Top>(
  status: Status,
  result: Result
) =>
  Schema.Struct({
    ...evidenceOutlineFields(evidenceFile(status), result),
    /** The patch between the two snapshots. */
    diff: Schema.String.check(wellFormed, Schema.isMaxLength(maxEvidenceDiffLength))
  })

/** Evidence as it is read: a file's change and a test's result are open. */
const Evidence = evidence(openEnum(knownFileChanges), openEnum(knownTestResults)).check(
  totalHunks,
  evidenceDecisions
)

/** Evidence as the Agent Manager writes it, through its dedicated call. Closed. */
export const EvidenceEntryInput = evidence(
  Schema.Literals(knownFileChanges),
  Schema.Literals(knownTestResults)
).check(totalHunks, evidenceDecisions)
export type EvidenceEntryInput = typeof EvidenceEntryInput.Type

/**
 * Evidence as an agent reads it through the Agent Manager's tools: without
 * the patch and the files' hunks, which can make one entry 200,000
 * characters long (workflows 0024). The commits, the files with
 * their change and counts, the test runs, `cut` and the span stay.
 */
export const EvidenceOutline = Schema.Struct(
  evidenceOutlineFields(
    Schema.Struct(evidenceFileFields(openEnum(knownFileChanges))),
    openEnum(knownTestResults)
  )
).check(evidenceDecisions)
export type EvidenceOutline = typeof EvidenceOutline.Type

// Pointer entries (evidence-pointers-jira 0004): an outside action the
// Agent Manager saw the session's agent take, and the item it took it on.

export const knownPointerActions = [
  "pull_request_opened",
  "issue_opened",
  "pushed",
  "commented",
  "merged"
] as const
export type KnownPointerAction = (typeof knownPointerActions)[number]

/** The kinds of item each action is taken on. */
const pointerKinds: Record<KnownPointerAction, ReadonlyArray<string>> = {
  pull_request_opened: ["pull-request"],
  issue_opened: ["issue"],
  pushed: ["commit"],
  commented: ["pull-request", "issue", "commit"],
  merged: ["pull-request"]
}

const pointerFields = {
  type: Schema.Literal("pointer"),
  /** The turn it was taken in: the session's, as the entry's `session` names it. */
  turn: EntrySession,
  /** The tool call it was read from. */
  toolCallId: ToolCallReference
}

/** A pointer as it is read: the action is open, and the link is read as any link is. */
const Pointer = Schema.Struct({
  ...pointerFields,
  action: openEnum(knownPointerActions),
  link: Link
})

/**
 * A pointer as the Agent Manager writes it, through its dedicated call:
 * its link must be a forge item the Coordinator recognises, of a kind the
 * action is taken on. Closed.
 */
export const PointerEntryInput = Schema.Struct({
  ...pointerFields,
  action: Schema.Literals(knownPointerActions),
  link: LinkInput
}).check(
  // Read from the target, not from `forge`, which a writer may leave out:
  // the Coordinator reads it again, with the Jira sites the engineer added,
  // and refuses an address that is no item's at any of them.
  Schema.makeFilter(({ action, link }) =>
    [noJiraSites, anyJiraSite].every(
      (sites) => forgeItemOf(link.kind, link.target, sites) === undefined
    )
      ? { path: ["link"], issue: "Expected the address of a pull request, issue or commit" }
      : pointerKinds[action].includes(link.kind)
        ? undefined
        : { path: ["link", "kind"], issue: `Expected ${pointerKinds[action].join(" or ")}` }
  )
)
export type PointerEntryInput = typeof PointerEntryInput.Type

// What a workflow's run wrote outside (workflows 0005, 0010): a pointer of the
// run's rather than of a session's turn, and a kind of its own, since a client
// from before workflows reads every `pointer` as a turn's.

/**
 * What the run did. A state set is said as what it did to the item, and a
 * Jira transition by the name of the status it reached. No item was opened or
 * merged: a workflow does neither.
 */
export const KnownWorkflowWrite = Schema.Union([
  Schema.Struct({ type: Schema.Literal("commented") }),
  Schema.Struct({
    type: Schema.Literal("labels_changed"),
    added: Schema.Array(Schema.String.check(wellFormed, Schema.isMaxLength(255))).check(
      Schema.isMaxLength(maxListLength)
    ),
    removed: Schema.Array(Schema.String.check(wellFormed, Schema.isMaxLength(255))).check(
      Schema.isMaxLength(maxListLength)
    )
  }),
  Schema.Struct({ type: Schema.Literal("closed") }),
  Schema.Struct({ type: Schema.Literal("reopened") }),
  Schema.Struct({
    type: Schema.Literal("transitioned"),
    status: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(255))
  })
])
export type KnownWorkflowWrite = typeof KnownWorkflowWrite.Type

/** The run and the step of it, on the Agent Manager that ran it. */
export const WorkflowRunStep = Schema.Struct({
  managerId: ManagerId,
  runId: WorkflowRunId,
  stepId: WorkflowStepId,
  /** How often the step had run before, in a loop: from 0. */
  iteration: Schema.Natural
})
export type WorkflowRunStep = typeof WorkflowRunStep.Type

/** A run's pointer as it is read: what it did is open. */
const WorkflowPointer = Schema.Struct({
  type: Schema.Literal("workflow_pointer"),
  workflow: Schema.Struct({
    id: WorkflowId,
    name: DisplayName.check(wellFormed),
    version: WorkflowVersionNumber
  }),
  run: WorkflowRunStep,
  action: Schema.Union([
    KnownWorkflowWrite,
    unknownType(KnownWorkflowWrite.members.map((action) => action.fields.type.literal))
  ]),
  link: Link
})

/**
 * What the Agent Manager writes of it, through its dedicated call: the
 * Coordinator names the workflow from its library. The link is a pull
 * request, an issue or a Jira issue. Closed.
 */
export const WorkflowPointerInput = Schema.Struct({
  run: WorkflowRunStep,
  action: KnownWorkflowWrite,
  link: LinkInput
}).check(
  Schema.makeFilter(({ link }) =>
    link.kind === "pull-request" || link.kind === "issue"
      ? undefined
      : { path: ["link", "kind"], issue: "Expected pull-request or issue" }
  )
)
export type WorkflowPointerInput = typeof WorkflowPointerInput.Type

const KnownEntryBody = Schema.Union([
  Note,
  Report,
  Decision,
  Review,
  Check,
  Evidence,
  Pointer,
  WorkflowPointer
])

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
/** Evidence as it is read. */
export type EvidenceBody = Extract<EntryBody, { readonly type: "evidence" }>
/** A pointer as it is read. */
export type PointerBody = Extract<EntryBody, { readonly type: "pointer" }>
/** A workflow run's pointer as it is read. */
export type WorkflowPointerBody = Extract<EntryBody, { readonly type: "workflow_pointer" }>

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
  session: Schema.optionalKey(EntrySessionStamp),
  createdAt: Timestamp,
  body: EntryBody
})
export type Entry = typeof Entry.Type

const OutlinedKnownEntryBody = Schema.Union([
  Note,
  Report,
  Decision,
  Review,
  Check,
  EvidenceOutline,
  Pointer,
  WorkflowPointer
])

/** An entry as an agent reads it through the Agent Manager's tools: evidence outlined. */
export const OutlinedEntry = Schema.Struct({
  ...Entry.fields,
  body: Schema.Union([
    OutlinedKnownEntryBody,
    unknownType(OutlinedKnownEntryBody.members.map((body) => body.fields.type.literal))
  ])
})
export type OutlinedEntry = typeof OutlinedEntry.Type

/** Evidence without its patch and its files' hunks. */
export const outlineEvidence = ({
  diff: _diff,
  files,
  ...rest
}: EvidenceBody): EvidenceOutline => ({
  ...rest,
  files: files.map(({ hunks: _hunks, ...file }) => file)
})

/** The entry, its evidence outlined if it is evidence, for an agent to read. */
export const outlineEntry = (entry: Entry): OutlinedEntry => {
  const { body } = entry
  return body.type === "evidence" ? { ...entry, body: outlineEvidence(body) } : { ...entry, body }
}

/** A session in a workstream. A session is in at most one at a time. */
export const Attachment = Schema.Struct({
  sessionId: SessionId,
  workstreamId: WorkstreamId,
  attachedAt: Timestamp,
  // Absent for the Coordinator’s own machine, including pre-team attachments.
  machineId: Schema.optionalKey(MachineId)
})
export type Attachment = typeof Attachment.Type
