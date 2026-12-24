import {
  AgentEntryInput,
  AgentKind,
  anyJiraSite,
  CheckEntryInput,
  type CheckerWriteForbidden,
  type CheckerSubscriptionForbidden,
  type ForgeItemNotRecognised,
  type SessionClosed,
  type SubscriptionNotFound,
  type IdempotencyKeyReused,
  type InvalidWorkflowDefinition,
  type InvalidDecisionReference,
  type InvalidDecisionSourceTrust,
  type NotSessionWorkstream,
  type SessionAlreadyAttached,
  type SessionNotAttached,
  type SessionNotChecker,
  type SessionNotOnMachine,
  type StoreError,
  type WorkflowNameTaken,
  type WorkflowNotFound,
  type WorkstreamNotFound,
  Author,
  CoordinatorIdempotencyKey,
  deriveDecisionStates,
  Entry,
  outlineEntry,
  EntryId,
  EntrySessionStamp,
  KnownLinkKind,
  LinkInputs,
  Markdown,
  maxLinkLabelLength,
  maxLinkTargetLength,
  knownStaleVerdicts,
  maxListLength,
  NonEmptyMarkdown,
  readWorkflowDefinition,
  savedDefinition,
  SessionId,
  Subscription,
  SubscriptionId,
  SubscriptionTargetInput,
  type SessionWorkstreamStart,
  sourceTrustRequired,
  Timestamp,
  WorkflowId,
  workflowNameKey,
  WorkflowVersionNumber,
  Workstream,
  WorkstreamId,
  WorkstreamTitle,
  recogniseLink
} from "@kunkodo/protocol"
import { Context, Effect, Option, Schema } from "effect"
import { McpServer, Tool, Toolkit } from "effect/ai"
import { createHash } from "node:crypto"
import { AgentDrivers, authorNames } from "./AgentDrivers.ts"
import { kunkodoCheckerTools } from "./AgentMcp.ts"
import { CheckerStore } from "./CheckerStore.ts"
import { CoordinatorConnection, type CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { McpTokens } from "./McpTokens.ts"
import { isObject, TextPart } from "./ToolAnswers.ts"
import {
  definitionGuide,
  libraryPage,
  libraryPageSize,
  modeProblems,
  refusedDefinition,
  showDefinition,
  ShownWorkflow,
  shownName,
  shownWorkflow,
  showStep,
  stepAgents
} from "./WorkflowTools.ts"
import {
  type EntryView,
  WorkstreamAnswer,
  workstreamItem,
  workstreamPage
} from "./WorkstreamTools.ts"

// The tools of Kunkodo's MCP server (workstream-coordinator-core 0003, 0018).
// Every call is on behalf of the session whose token came with it, which the
// Agent Manager names to the Coordinator; the agent cannot name another.

/** The session that calls, known by its token (`KunkodoMcp.ts`). */
export class McpCaller extends Context.Service<
  McpCaller,
  {
    readonly sessionId: SessionId
    readonly agent: AgentKind
    /** A checker session (decision-review 0003) has tools of its own. */
    readonly checker: boolean
  }
>()("kunkodo/agent-manager/McpCaller") {}

/**
 * Why a tool did nothing, in words for the model. Its message is all that the
 * agent gets.
 */
export class KunkodoToolError extends Schema.TaggedError<KunkodoToolError>()("KunkodoToolError", {
  message: Schema.String
}) {}

const fail = (message: string) => Effect.fail(new KunkodoToolError({ message }))

/** Leaves room for the prefix that keeps it apart from the keys made here. */
const AgentKey = CoordinatorIdempotencyKey.check(Schema.isMaxLength(200)).annotate({
  description:
    "Optional. A key of your own for this write, a new one for each distinct write. Use the same key only to repeat this very write, in any turn: it returns the first entry instead of writing again. Without a key, an identical call is written once in this session, in any turn; to write the same words again on purpose, give a new key."
})

const idempotencyKey = Schema.optionalKey(AgentKey)

const workstreamId = WorkstreamId.annotate({
  description:
    "The id of your session's workstream, as get_session_workstream gives it. Writing anywhere else is refused."
})

/**
 * A link as an agent gives it: its kind may be left to recognition, so a
 * GitHub or Gitea pull request, issue or commit address, or a Jira issue's at
 * `*.atlassian.net`, becomes that item.
 * The Coordinator reads the item's repository and number or sha from the
 * address (workstream-coordinator-core 0026).
 */
const ToolLinks = Schema.Array(
  Schema.Struct({
    target: Schema.NonEmptyString.check(Schema.isMaxLength(maxLinkTargetLength)).annotate({
      description:
        "What it points to: an http(s) address, a path in the repository, or a Kunkodo workstream or entry id."
    }),
    label: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(maxLinkLabelLength)).annotate({
        description: "Optional. What to show in place of the target."
      })
    ),
    kind: Schema.optionalKey(
      KnownLinkKind.annotate({
        description:
          "Optional. url: a web page. path: a path in a repository. workstream or entry: a Kunkodo id as the target. pull-request, issue or commit: an item at a forge, by its address. Left out, it is recognised from the target: a GitHub or Gitea pull request, issue or commit address, or a Jira issue at an atlassian.net site, is that item, another http(s) address a url, anything else a path. For a Jira issue at another site the engineer added, give issue yourself. Give workstream or entry yourself: an id alone is not recognised."
      })
    )
  })
)
  .check(Schema.isMaxLength(maxListLength))
  .annotate({
    description:
      "What it concerns, such as files, a pull request, an issue, a commit or other entries: the most precise targets there are."
  })
type ToolLinks = typeof ToolLinks.Type

/** The links as the Coordinator takes them, each with the kind given or recognised. */
const linkInputs = (links: ToolLinks): typeof LinkInputs.Encoded =>
  links.map(({ target, label, kind }) => ({
    kind: kind ?? recogniseLink(target).kind,
    target,
    ...(label === undefined ? {} : { label })
  }))

/** It reads and changes nothing. */
const readOnly = Context.make(Tool.Readonly, true).pipe(
  Context.add(Tool.Destructive, false),
  Context.add(Tool.Idempotent, true),
  Context.add(Tool.OpenWorld, false)
)

/** It adds to the record and changes nothing in it; a repeat writes nothing more. */
const appends = Context.make(Tool.Readonly, false).pipe(
  Context.add(Tool.Destructive, false),
  Context.add(Tool.Idempotent, true),
  Context.add(Tool.OpenWorld, false)
)

const common = () => ({ failure: KunkodoToolError, dependencies: [McpCaller] })

const Written = Schema.Struct({ entry: Entry })

const ListWorkstreams = Tool.make("list_workstreams", {
  ...common(),
  description:
    "Lists every workstream in Kunkodo's Workstream Coordinator: the record of what the engineer and agents are building, and why.",
  success: Schema.Struct({ workstreams: Schema.Array(Workstream) })
})
  .annotate(Tool.Title, "List workstreams")
  .annotateMerge(readOnly)

const GetWorkstream = Tool.make("get_workstream", {
  ...common(),
  description:
    "Reads a workstream's record: its brief, stage and links, the sessions put in it last, and its entries in log order, each decision with its status now. A long record comes in pages: while there is a `nextEntry`, go on with it as `fromEntry`, since later entries can bear on the same thing. What is too long for a page comes as { cutId, kind, outline }, with a long text as { cut, length } and a long list ending in { more }: read it in full with `item`. Evidence entries come without their patch and their files' hunks: the commits, the files changed with their line counts, the test runs and the transcript span. For just your session's workstream id and summary, use get_session_workstream.",
  parameters: Schema.Struct({
    workstreamId: WorkstreamId,
    fromEntry: Schema.optionalKey(
      EntryId.annotate({
        description: "Optional. For the next page: `nextEntry` of the page before."
      })
    ),
    item: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Optional. The id of one entry, or the workstream's own, to read just that in full: as `item`, or where it is long as the parts of its JSON, in `text`."
      })
    ),
    from: Schema.optionalKey(
      Schema.Natural.annotate({
        description: "Optional. With `item`: the `next` of the part before."
      })
    )
  }),
  success: WorkstreamAnswer
})
  .annotate(Tool.Title, "Read a workstream")
  .annotateMerge(readOnly)

/**
 * Why a session is in no workstream, as far as the Agent Manager's record of
 * its start and the Coordinator's of its detaches say (0028).
 */
const NoWorkstream = Schema.Literals([
  "none-chosen",
  "start-failed",
  "detached",
  "unknown"
]).annotate({
  description:
    "Only when `workstream` is null. none-chosen: the engineer started this session in no workstream. start-failed: a workstream was asked for at the start, and joining or creating it failed or was never confirmed. detached: the engineer took the session out of its workstream. unknown: nothing reliable is known."
})
type NoWorkstream = typeof NoWorkstream.Type

/**
 * Why a session is in none: a detach the Coordinator recorded wins over
 * whatever its start asked for. With a Coordinator too old to say
 * (`detachedAt` undefined), a detach cannot be ruled out, so it is unknown.
 */
export const whyNoWorkstream = (
  start: Option.Option<SessionWorkstreamStart | null>,
  detachedAt: number | null | undefined
): NoWorkstream => {
  if (detachedAt === undefined) return "unknown"
  if (detachedAt !== null) return "detached"
  if (Option.isNone(start)) return "unknown"
  if (start.value === null) return "none-chosen"
  return start.value.type === "failed" ? "start-failed" : "unknown"
}

const GetSessionWorkstream = Tool.make("get_session_workstream", {
  ...common(),
  description:
    "Gets this session's workstream id, title, brief, stage and links without loading its history; use get_workstream for its entries. Call it when substantive work starts. `workstream` is null when the session is in none, and `noWorkstream` then says why, as far as it is known. Leave a session in none as it is unless the engineer asks for a workstream.",
  success: Schema.Struct({
    workstream: Schema.NullOr(Workstream),
    noWorkstream: Schema.optionalKey(NoWorkstream)
  })
})
  .annotate(Tool.Title, "Read this session's workstream")
  .annotateMerge(readOnly)

const textEntry = <const Name extends string>(name: Name, description: string, title: string) =>
  Tool.make(name, {
    ...common(),
    description,
    parameters: Schema.Struct({
      workstreamId,
      text: NonEmptyMarkdown.annotate({ description: "Markdown." }),
      idempotencyKey
    }),
    success: Written
  })
    .annotate(Tool.Title, title)
    .annotateMerge(appends)

const WriteNote = textEntry(
  "write_note",
  "Adds a note to this session's workstream: durable context that another session would need, such as a constraint, a caveat or how something works. Write one without waiting to be asked when you learn such a thing; skip routine progress and what is already recorded. A choice goes in write_decision, the findings of research or an investigation in write_report. Entries are never changed afterwards.",
  "Write a note"
)

const WriteReport = textEntry(
  "write_report",
  "Adds a report to this session's workstream: completed research or an investigation that produced findings worth preserving: what was found, what was checked, and what is left open. Write one without waiting to be asked when such work ends, after recording any decisions it settles; never for finishing an ordinary task or for routine progress. Comparing options solely to recommend a choice is part of that decision. While awaiting the engineer's answer, keep the recommendation in chat. Once agreed, record the decision and its rationale without a separate report. Entries are never changed afterwards.",
  "Write a report"
)

const WriteDecision = Tool.make("write_decision", {
  ...common(),
  description:
    "Records a decision in this session's workstream: a settled choice that affects how the work is built, behaves or is maintained, with the options rejected and the rationale. Record each such choice without waiting to be asked, as it is made, including choices the engineer instructed; skip routine ones. Read the workstream's decisions with get_workstream first. It is declared until the engineer approves or disputes it, or a later decision supersedes it. To replace an earlier decision, list it in `supersedes`. Entries are never changed afterwards.",
  parameters: Schema.Struct({
    workstreamId,
    choice: NonEmptyMarkdown.annotate({ description: "What was decided. Markdown." }),
    optionsRejected: Markdown.annotate({
      description: "The options not taken, each with why. Markdown; empty if there were none."
    }),
    rationale: NonEmptyMarkdown.annotate({
      description: "Why. Markdown. Say so if the engineer agreed to it in this session."
    }),
    authority: Schema.Literals(["instructed", "externally-informed", "own-call"]).annotate({
      description:
        "Where the choice came from. instructed: the engineer specified it, or picked it over your recommendation. own-call: you chose or recommended it, even if the engineer agreed in chat. externally-informed: a source outside the session settled it; name it in sourceTrust. Approval is separate from authority: only the engineer gives it, by reviewing the decision."
    }),
    sourceTrust: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(200)).annotate({
        description: `Required for externally-informed only. Name the source. ${sourceTrustRequired}`
      })
    ),
    needsReview: Schema.Boolean.annotate({
      description:
        "True when the engineer has not already agreed to this choice and it is consequential, uncertain, changes agreed behaviour, or reverses an earlier decision. False when the engineer agreed to it in this session (say so in the rationale), or when it is routine and within an established direction. It asks for the engineer's attention; it neither approves the decision nor blocks the work."
    }),
    supersedes: Schema.optionalKey(
      Schema.Array(EntryId).check(Schema.isMaxLength(maxListLength)).annotate({
        description:
          "The ids of earlier decisions in this workstream that this one replaces; get_workstream shows each decision's status and what superseded it. Each is superseded at once, before the engineer has reviewed this one. Leave it out for a new choice."
      })
    ),
    links: Schema.optionalKey(ToolLinks),
    idempotencyKey
  }),
  success: Written
})
  .annotate(Tool.Title, "Record a decision")
  .annotateMerge(appends)

const CreateWorkstream = Tool.make("create_workstream", {
  ...common(),
  description:
    "Creates a workstream for this session, active at once, and puts the session in it. Only when the engineer asks for one or has already said to: a session in no workstream may be so on purpose. Only for a session in no workstream; the engineer moves sessions between workstreams.",
  parameters: Schema.Struct({
    title: WorkstreamTitle,
    brief: Schema.optionalKey(Markdown.annotate({ description: "What it is for. Markdown." })),
    links: Schema.optionalKey(ToolLinks),
    idempotencyKey
  }),
  success: Schema.Struct({ workstream: Workstream })
})
  .annotate(Tool.Title, "Create a workstream for this session")
  .annotateMerge(appends)

const WriteCheck = Tool.make("write_check", {
  ...common(),
  description:
    "Records your check of the turn you were started to check: one result for each decision you were given, a stale verdict for each approved decision you were given, and what you found that no decision declares. Only a checker session has this tool. Entries are never changed afterwards.",
  parameters: Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        decisionId: EntryId,
        result: Schema.Literals(["corroborated", "unsupported"]).annotate({
          description:
            "corroborated: the evidence shows what the decision declares. unsupported: it does not."
        }),
        reason: Schema.NonEmptyString.check(Schema.isMaxLength(500)).annotate({
          description: "Why, in at most 500 characters."
        })
      })
    )
      .check(Schema.isMaxLength(maxListLength))
      .annotate({ description: "One for each decision you were given, and for no other." }),
    stale: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          decisionId: EntryId,
          verdict: Schema.Literals(knownStaleVerdicts).annotate({
            description:
              "upended: the choice the approved decision records no longer holds. holds: it still does, as after a refactor that keeps the choice."
          }),
          reason: Schema.NonEmptyString.check(Schema.isMaxLength(500)).annotate({
            description: "Why, in at most 500 characters."
          })
        })
      )
        .check(Schema.isMaxLength(maxListLength))
        .annotate({
          description:
            "One for each approved decision you were given to judge, and for no other. Leave it out when you were given none."
        })
    ),
    undeclared: Markdown.annotate({
      description:
        "What the evidence shows that no decision declares. Markdown; empty if you found nothing."
    })
  }),
  success: Written
})
  .annotate(Tool.Title, "Write the check of a turn")
  .annotateMerge(appends)

const Subscribe = Tool.make("subscribe", {
  ...common(),
  description:
    "Follow a decision, a GitHub or Gitea item, or a Jira issue in this session's workstream. Kunkodo sends its changes to this session as events.",
  parameters: Schema.Struct({
    target: SubscriptionTargetInput.annotate({
      description:
        "A decision by id, a GitHub or Gitea pull request, issue or commit by URL, or a Jira issue by URL. Include this session's workstream id."
    }),
    idempotencyKey: AgentKey.annotate({
      description:
        "Give a new key for each intentional subscribe, including following an item again after removal. Repeat the same key after a lost reply."
    })
  }),
  success: Schema.Struct({ subscription: Subscription })
})
  .annotate(Tool.Title, "Follow an item")
  .annotateMerge(appends)

const Unsubscribe = Tool.make("unsubscribe", {
  ...common(),
  description: "End one of this session's subscriptions, by id from list_subscriptions.",
  parameters: Schema.Struct({ subscriptionId: SubscriptionId, idempotencyKey }),
  success: Schema.Struct({ subscription: Subscription })
})
  .annotate(Tool.Title, "End a subscription")
  .annotateMerge(appends)

const ListSubscriptions = Tool.make("list_subscriptions", {
  ...common(),
  description: "List the items this session currently follows.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({ subscriptions: Schema.Array(Subscription) })
})
  .annotate(Tool.Title, "List subscriptions")
  .annotateMerge(readOnly)

const WriteWorkflow = Tool.make("write_workflow", {
  ...common(),
  description:
    "Saves a workflow in Kunkodo's library: steps that run by themselves when something happens in a workstream, such as an agent's turn and then a comment on the pull request. Only when the engineer asks for a workflow or a change to one. Each save is a new version, and saving runs nothing: only the engineer enables a version, on the Workflows page. To change a workflow, read it with get_workflow and send its whole changed definition with `basedOn`. A refusal says what to change. Once it is saved, tell the engineer what it does, what it writes outside Kunkodo, and that it is theirs to enable.",
  parameters: Schema.Struct({
    name: Schema.String.annotate({
      description:
        "The workflow's name, which no other in the library has: one line, at most 100 characters. Another name with `basedOn` renames it."
    }),
    definition: Schema.JsonObject.annotate({ description: definitionGuide }),
    basedOn: Schema.optionalKey(
      Schema.Struct({ workflowId: WorkflowId, version: WorkflowVersionNumber }).annotate({
        description:
          "Leave it out for a new workflow. For a new version of one: its id and the version you changed, its latest, as get_workflow gives them."
      })
    ),
    retry: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Only to repeat a call whose save was not confirmed: the `retry` its answer gave, with everything else as it was."
      })
    )
  }),
  success: Schema.Struct({
    workflowId: WorkflowId,
    name: Schema.String,
    version: WorkflowVersionNumber,
    nextStep: Schema.String
  })
})
  .annotate(Tool.Title, "Save a workflow")
  .annotateMerge(appends)
  // A misspelled `basedOn` would otherwise be dropped, and make a new workflow.
  .annotate(Tool.Strict, true)

const GetWorkflow = Tool.make("get_workflow", {
  ...common(),
  description:
    "Reads one workflow of Kunkodo's library, by `id` or by `name`: a version's definition, with who wrote it and when, and the workflow's latest version. With `whole` true `definition` is all there, as write_workflow takes it. A long one comes as an `outline` instead, which cannot be saved: a long text in it is { cut, length }, its start and its length, and `nextStep`, when there is one, is where to go on with `fromStep`. To change an outlined workflow, put its definition together from all of its steps: read each that has a cut text in full with `step`, whose long text comes in parts, the next `from` its `next`.",
  parameters: Schema.Struct({
    id: Schema.optionalKey(WorkflowId.annotate({ description: "The workflow's id." })),
    name: Schema.optionalKey(
      Schema.String.annotate({ description: "The workflow's name, instead of its id." })
    ),
    version: Schema.optionalKey(
      WorkflowVersionNumber.annotate({ description: "Optional. Left out, the latest." })
    ),
    fromStep: Schema.optionalKey(
      Schema.Natural.annotate({
        description: "Optional. For the rest of an outline: its `nextStep`. Steps count from 0."
      })
    ),
    step: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional. The id of one step, to read it in full." })
    ),
    from: Schema.optionalKey(
      Schema.Natural.annotate({
        description: "Optional. With `step`: the `next` of the part before."
      })
    )
  }),
  success: Schema.Struct({
    workflow: ShownWorkflow,
    version: Schema.Struct({
      version: WorkflowVersionNumber,
      name: Schema.String,
      author: Author,
      session: EntrySessionStamp,
      createdAt: Timestamp
    }),
    whole: Schema.optionalKey(Schema.Boolean),
    definition: Schema.optionalKey(Schema.JsonObject),
    outline: Schema.optionalKey(Schema.JsonObject),
    nextStep: Schema.optionalKey(Schema.Natural),
    step: Schema.optionalKey(Schema.Json),
    text: Schema.optionalKey(TextPart)
  })
})
  .annotate(Tool.Title, "Read a workflow")
  .annotateMerge(readOnly)

const ListWorkflows = Tool.make("list_workflows", {
  ...common(),
  description: `Lists the workflows in Kunkodo's library, oldest first, at most ${libraryPageSize} at a time, each with its id, name and latest version. get_workflow reads what one does.`,
  parameters: Schema.Struct({
    after: Schema.optionalKey(
      WorkflowId.annotate({
        description: "For the next page: `next` of the page before, which the last page lacks."
      })
    )
  }),
  success: Schema.Struct({
    workflows: Schema.Array(ShownWorkflow),
    next: Schema.optionalKey(WorkflowId)
  })
})
  .annotate(Tool.Title, "List workflows")
  .annotateMerge(readOnly)

export const KunkodoTools = Toolkit.make(
  ListWorkstreams,
  GetWorkstream,
  GetSessionWorkstream,
  WriteNote,
  WriteReport,
  WriteDecision,
  CreateWorkstream,
  Subscribe,
  Unsubscribe,
  ListSubscriptions,
  WriteWorkflow,
  GetWorkflow,
  ListWorkflows,
  WriteCheck
)

const checkerTools = new Set<string>(kunkodoCheckerTools)

/**
 * Which tools a session sees and may call: a checker its own, the reads and
 * `write_check`; any other session every tool but that one. A tool that a
 * session does not see fails as one that does not exist.
 */
export const KunkodoToolVisibility = McpServer.visibility(({ target }) =>
  Effect.gen(function* () {
    const { checker } = yield* McpCaller
    return checker ? checkerTools.has(target) : target !== "write_check"
  })
)

/** The Coordinator's key for a checker's check, scoped to the checker session. */
export const checkKey = (turn: number) => `check:${turn}`

const alreadyChecked =
  "Nothing was written: you have written your check already, and a checker writes one."

/** JSON with its keys sorted, so that equal values give one text. */
/**
 * Whether a written check is the one submitted, but for verdicts left out:
 * its results and the rest the same, and its verdicts among those submitted.
 */
const sameCheck = (written: Entry["body"], submitted: CheckEntryInput) => {
  if (written.type !== "check") return false
  const { stale: writtenStale, ...rest } = written
  const { stale: submittedStale, ...wanted } = submitted
  const offered = new Set((submittedStale ?? []).map(canonical))
  return (
    canonical(rest) === canonical(wanted) &&
    (writtenStale ?? []).every((verdict) => offered.has(canonical(verdict)))
  )
}

const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.entries(value)
          .filter(([, field]) => field !== undefined)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, field]) => `${JSON.stringify(key)}:${canonical(field)}`)
          .join(",")}}`
      : JSON.stringify(value)

const digestOf = (input: unknown) =>
  createHash("sha256").update(canonical(input)).digest("hex").slice(0, 16)

/** A call of `write_workflow` to repeat: its own id, and a digest of what it sent. */
const retryId = /^[0-9a-f-]{36}\.[0-9a-f]{16}$/

/**
 * The Coordinator's key for a write (0018, 0028). The agent's own, apart from
 * the others by its prefix. Otherwise one made from the tool and what it was
 * given: a call that is repeated, as after an answer that was lost, is written
 * once, in whatever turn it comes. Keys are scoped to the session by the
 * Coordinator.
 */
export const writeKey = (
  tool: string,
  {
    idempotencyKey: own,
    ...input
  }: {
    readonly idempotencyKey?: string | undefined
    readonly [field: string]: unknown
  }
) =>
  own !== undefined
    ? `agent:${own}`
    : `call:${tool}:${createHash("sha256").update(canonical(input)).digest("hex")}`

type ToolFailure =
  | KunkodoToolError
  | CoordinatorConnectionError
  | CheckerWriteForbidden
  | CheckerSubscriptionForbidden
  | ForgeItemNotRecognised
  | SessionClosed
  | SubscriptionNotFound
  | SessionNotChecker
  | SessionNotOnMachine
  | WorkstreamNotFound
  | SessionNotAttached
  | NotSessionWorkstream
  | SessionAlreadyAttached
  | InvalidDecisionReference
  | InvalidDecisionSourceTrust
  | IdempotencyKeyReused
  | InvalidWorkflowDefinition
  | WorkflowNameTaken
  | WorkflowNotFound
  | StoreError

// Each says first that the Coordinator is unavailable, then why: sessions go
// on without it (workstream-coordinator-core 0027).
const coordinatorDown = {
  token: "The Workstream Coordinator is unavailable: it is not set up on this machine",
  challenge: "The Workstream Coordinator is unavailable: it did not answer",
  listener: "The Workstream Coordinator is unavailable: it is not running"
} as const

const referenceProblems = {
  missing: "is not in the record",
  not_a_decision: "is not a decision",
  other_workstream: "is in another workstream",
  outside_checked_turn: "is outside the checked session or turn",
  not_before_checked_turn: "was written in or after the checked turn",
  outside_turn: "is outside the session or turn",
  unlisted: "is a decision of the turn that the evidence leaves out",
  already_evidenced: "is in another evidence entry already",
  not_approved: "is not an approved decision",
  stale: "is stale already"
} as const

/** What failed, in words for the model, which gets nothing else of it. */
const explain =
  (writes: boolean, subscription = false) =>
  (error: ToolFailure): KunkodoToolError => {
    const told = (message: string) => new KunkodoToolError({ message })
    switch (error._tag) {
      case "KunkodoToolError":
        return error
      case "CoordinatorConnectionError":
        if (error.step === "unconfirmed")
          return told(
            writes
              ? "The Workstream Coordinator did not confirm the write, which may have been recorded. Repeat the same call, with the same idempotencyKey if you gave one, in this turn or a later one: it is not written twice."
              : "The Workstream Coordinator did not answer in time. Try again."
          )
        return told(
          `${coordinatorDown[error.step]}, so nothing was ${writes ? "written" : "read"}. The engineer can start it from the Kunkodo app.`
        )
      case "WorkstreamNotFound":
        return told(`There is no workstream with the id ${error.workstreamId}.`)
      case "SessionNotAttached":
        return told(
          subscription
            ? "This session is in no workstream and cannot follow an item. The engineer can put the session in a workstream."
            : "This session is in no workstream, so nothing was written. That may be the engineer's choice: use create_workstream only if they ask for a workstream or have already said to. The engineer can also put the session in one."
        )
      case "NotSessionWorkstream":
        return told(
          `This session is in the workstream ${error.current}, not ${error.workstreamId}. An agent writes only to its own session's workstream.`
        )
      case "SessionNotOnMachine":
        return told(
          "The Workstream Coordinator has this session on another machine, so nothing was written. The engineer has to sort that out."
        )
      case "SessionAlreadyAttached":
        return told(
          `This session is in the workstream ${error.workstreamId} already. create_workstream is only for a session in none; the engineer moves sessions.`
        )
      case "CheckerSubscriptionForbidden":
        return told("Checker sessions have no subscriptions.")
      case "ForgeItemNotRecognised":
        return told(
          `${error.url} is not an item Kunkodo reads: a Jira issue there needs the engineer to add its site on the Integrations page.`
        )
      case "SessionClosed":
        return told("This session is closed and cannot follow an item.")
      case "SubscriptionNotFound":
        return told(
          "This session has no subscription with that id. Use list_subscriptions to find its subscriptions."
        )
      case "CheckerWriteForbidden":
        return told("A checker session can only write checks.")
      case "SessionNotChecker":
        return told("Only a checker session writes checks.")
      case "InvalidDecisionReference":
        return told(
          `The entry ${error.entryId} ${referenceProblems[error.problem]}. ${subscription ? "Follow a decision in this session's workstream." : "A decision supersedes only earlier decisions of the same workstream."}`
        )
      case "InvalidDecisionSourceTrust":
        return told(error.message)
      case "IdempotencyKeyReused":
        return told(
          "That idempotencyKey was used before, for another write in this session. Use a new one."
        )
      case "InvalidWorkflowDefinition":
        return told(refusedDefinition(error.problems))
      case "WorkflowNameTaken":
        return told(
          `Nothing was saved: the workflow ${error.workflowId} has the name ${JSON.stringify(error.workflowName)} already. If that is the one to change, read it with get_workflow and give \`basedOn\`. Otherwise choose another name.`
        )
      case "WorkflowNotFound":
        return told(
          `${writes ? "Nothing was saved: there" : "There"} is no workflow with the id ${error.workflowId}${error.version === undefined ? "" : ` that has a version ${error.version}`}. list_workflows gives each workflow's id and latest version.`
        )
      case "StoreError":
        return told(
          writes
            ? "The Workstream Coordinator could not store this, so nothing was written. Try again."
            : "The Workstream Coordinator could not read this. Try again."
        )
    }
  }

const read = <A, R>(effect: Effect.Effect<A, ToolFailure, R>) =>
  Effect.mapError(effect, explain(false))
const write = <A, R>(effect: Effect.Effect<A, ToolFailure, R>, subscription = false) =>
  Effect.mapError(effect, explain(true, subscription))

const NewSessionWorkstream = Schema.Struct({
  title: WorkstreamTitle,
  brief: Schema.optionalKey(Markdown),
  links: Schema.optionalKey(LinkInputs)
})

/**
 * What a tool would send, checked against the protocol's own schema before
 * it goes: the tools' parameters cannot say all of it (one field that depends
 * on another, ids that must differ), and a value the RPC client refuses to
 * encode would reach the agent as an internal error.
 */
const checked = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Encoded"]) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      (error) =>
        new KunkodoToolError({
          message: `Nothing was written: the Workstream Coordinator would refuse this. ${error.message}`
        })
    )
  ) as Effect.Effect<S["Type"], KunkodoToolError>

/** The handlers, for the session in `McpCaller`. */
export const KunkodoToolsLive = KunkodoTools.toLayer(
  Effect.gen(function* () {
    const coordinator = yield* CoordinatorConnection
    const tokens = yield* McpTokens
    const checkerStore = yield* CheckerStore
    const drivers = yield* AgentDrivers
    const ids = yield* IdGenerator

    const record = (sessionId: SessionId, id: WorkstreamId) =>
      coordinator.manager((client) =>
        Effect.all([
          client.GetWorkstream({ sessionId, workstreamId: id }),
          client.ListEntries({ sessionId, workstreamId: id })
        ]).pipe(
          Effect.map(([{ workstream, sessions }, { entries }]) => {
            const states = deriveDecisionStates(entries)
            return {
              workstream,
              sessions,
              entries: entries.map((entry): EntryView => {
                const state = states.get(entry.id)
                const outlined = outlineEntry(entry)
                return state === undefined
                  ? { entry: outlined }
                  : { entry: outlined, decision: state }
              })
            }
          })
        )
      )

    /**
     * The session's turn now, the one that the call came in, which the entry
     * is stamped with. There is none before the first prompt.
     */
    const currentTurn = Effect.fn("KunkodoTools.currentTurn")(function* (sessionId: SessionId) {
      const turn = yield* tokens.turnOf(sessionId)
      if (turn === 0)
        return yield* fail("This session has had no prompt yet, so nothing is written.")
      return turn
    })

    const writeEntry = (tool: string) =>
      Effect.fn(`KunkodoTools.${tool}`)(function* (
        id: WorkstreamId,
        entry: typeof AgentEntryInput.Encoded,
        input: { readonly idempotencyKey?: string }
      ) {
        const { sessionId, agent } = yield* McpCaller
        const valid = yield* checked(AgentEntryInput, entry)
        const send = Effect.gen(function* () {
          const { turn, unvouchedEvent } =
            valid.type === "decision"
              ? yield* tokens.decisionTurn(sessionId)
              : { turn: yield* currentTurn(sessionId), unvouchedEvent: false }
          if (valid.type === "decision") {
            if (turn === 0)
              return yield* fail("This session has had no prompt yet, so nothing is written.")
            yield* checkerStore.recordDecisionWrite({ sessionId, turn, workstreamId: id })
          }
          const written = yield* coordinator.manager((client) =>
            client.WriteSessionEntry({
              session: { id: sessionId, turn, ...(unvouchedEvent ? { unvouchedEvent } : {}) },
              agent: authorNames[agent] ?? agent,
              workstreamId: id,
              entry: valid,
              idempotencyKey: writeKey(tool, input)
            })
          )
          // For the turn that wrote it, which the entry says: a repeat of its
          // key, in a later turn too, is answered with the first entry.
          const first = written.entry
          if (valid.type === "decision" && first.session?.id === sessionId)
            yield* checkerStore.recordWorkflowDecision(
              { sessionId, turn: first.session.turn, workstreamId: first.workstreamId },
              first.id
            )
          return written
        })
        if (valid.type !== "decision") return yield* send
        return yield* checkerStore.withDecisionWrites(sessionId, send)
      })

    /**
     * The definition under its name, unless an agent step names a mode its
     * agent does not have: the Coordinator, which knows no agent, would save
     * it, and the run would fail once enabled (workflows 0014).
     */
    const namedDefinition = Effect.fn("KunkodoTools.namedDefinition")(function* (
      name: string,
      { name: inner, ...rest }: Schema.JsonObject
    ) {
      // An agent may copy the name into the definition; two say nothing sure.
      if (inner !== undefined && inner !== name)
        return yield* fail(
          "Nothing was saved: the definition has a name of its own, which is not `name`. Leave it out of the definition."
        )
      const definition = { name, ...rest }
      const modes = new Map<string, ReadonlyArray<string>>()
      for (const agent of stepAgents) {
        const driver = yield* Effect.option(drivers.get(agent))
        if (Option.isSome(driver))
          modes.set(
            agent,
            driver.value.modes.map(({ id }) => id)
          )
      }
      const wrongModes = modeProblems(definition, (agent) => modes.get(agent))
      if (wrongModes.length === 0) return definition
      // With what else can be said without the Coordinator, to be put right at once.
      const others = yield* readWorkflowDefinition(definition, anyJiraSite).pipe(
        Effect.as([]),
        Effect.catchTag("InvalidWorkflowDefinition", ({ problems }) => Effect.succeed(problems))
      )
      return yield* fail(refusedDefinition([...others, ...wrongModes]))
    })

    return KunkodoTools.of({
      list_workstreams: () =>
        read(
          Effect.gen(function* () {
            const { sessionId } = yield* McpCaller
            return yield* coordinator.manager((client) => client.ListWorkstreams({ sessionId }))
          })
        ),
      get_workstream: ({ workstreamId: id, fromEntry, item, from }) =>
        read(
          Effect.gen(function* () {
            const { sessionId } = yield* McpCaller
            // The whole log, whatever is shown of it: a decision's status can
            // come from any later entry.
            const whole = yield* record(sessionId, id)
            const missing = (entry: string) =>
              fail(`The workstream ${id} has no entry ${entry.slice(0, 100)}.`)
            if (item !== undefined)
              return workstreamItem(whole, item, from) ?? (yield* missing(item))
            if (fromEntry === undefined) return workstreamPage(whole)
            const at = whole.entries.findIndex(({ entry }) => entry.id === fromEntry)
            return at === -1 ? yield* missing(fromEntry) : workstreamPage(whole, at)
          })
        ),
      get_session_workstream: () =>
        read(
          Effect.gen(function* () {
            const { sessionId } = yield* McpCaller
            const { workstream, detachedAt } = yield* coordinator.manager((client) =>
              client.FindSessionWorkstream({ sessionId })
            )
            if (workstream !== null) return { workstream }
            // Only to say why: a failed read of it says nothing reliable.
            const start = yield* tokens
              .startOf(sessionId)
              .pipe(Effect.orElseSucceed(() => Option.none()))
            return { workstream, noWorkstream: whyNoWorkstream(start, detachedAt) }
          })
        ),
      subscribe: (input) =>
        write(
          Effect.gen(function* () {
            const { sessionId, agent } = yield* McpCaller
            const { subscription } = yield* coordinator.manager((client) =>
              client.Subscribe({
                sessionId,
                agent: authorNames[agent] ?? agent,
                target: input.target,
                idempotencyKey: writeKey("subscribe", input)
              })
            )
            return { subscription }
          }),
          true
        ),
      unsubscribe: (input) =>
        write(
          Effect.gen(function* () {
            const { sessionId } = yield* McpCaller
            const { subscription } = yield* coordinator.manager((client) =>
              client.Unsubscribe({
                sessionId,
                subscriptionId: input.subscriptionId,
                idempotencyKey: writeKey("unsubscribe", input)
              })
            )
            return { subscription }
          })
        ),
      list_subscriptions: () =>
        read(
          Effect.gen(function* () {
            const { sessionId } = yield* McpCaller
            return yield* coordinator.manager((client) => client.ListSubscriptions({ sessionId }))
          })
        ),
      write_workflow: (input) =>
        write(
          Effect.gen(function* () {
            const { sessionId, agent } = yield* McpCaller
            const { name, basedOn } = input
            const definition = yield* namedDefinition(name, input.definition)
            const { turn, unvouchedEvent } = yield* tokens.decisionTurn(sessionId)
            if (turn === 0)
              return yield* fail("This session has had no prompt yet, so nothing is written.")
            // A key of its own for each call, since asking for the same again can
            // be meant (0014). Only a save that was not confirmed is repeated
            // under its key, which `retry` names, with what was first sent.
            const sent = digestOf({ definition, basedOn })
            const { retry } = input
            if (retry !== undefined && !retryId.test(retry))
              return yield* fail(
                "Nothing was saved: `retry` is not one that an unconfirmed save gave. Leave it out for a new save."
              )
            if (retry !== undefined && !retry.endsWith(`.${sent}`))
              return yield* fail(
                "Nothing was saved: this is not what the call that `retry` names sent. Repeat that call with the same name, definition and `basedOn`, or leave `retry` out for a new save."
              )
            const call = retry ?? `${yield* ids.callId}.${sent}`
            const { workflow, version } = yield* coordinator
              .manager((client) =>
                client.WriteWorkflowVersion({
                  session: { id: sessionId, turn, ...(unvouchedEvent ? { unvouchedEvent } : {}) },
                  agent: authorNames[agent] ?? agent,
                  ...(basedOn === undefined
                    ? {}
                    : { versionOf: { workflowId: basedOn.workflowId, basedOn: basedOn.version } }),
                  definition,
                  idempotencyKey: `call:write_workflow:${call}`
                })
              )
              .pipe(
                Effect.catchTag("WorkflowVersionConflict", ({ workflowId, latestVersion }) =>
                  fail(
                    basedOn !== undefined && basedOn.version > latestVersion
                      ? `Nothing was saved: the workflow ${workflowId} has no version ${basedOn.version}. Its latest is ${latestVersion}. Read that version again with get_workflow, make your change to its definition, and save it with \`basedOn\` naming version ${latestVersion}.`
                      : `Nothing was saved: the workflow ${workflowId} has a newer version, ${latestVersion}, whose changes yours would drop. Read that version with get_workflow, make your change to its definition and save it with \`basedOn\` naming version ${latestVersion}.`
                  )
                ),
                Effect.catchTag(
                  "CoordinatorConnectionError",
                  (error): Effect.Effect<never, ToolFailure> =>
                    error.step === "unconfirmed"
                      ? fail(
                          `The Workstream Coordinator did not confirm the save, which may have been made. Call write_workflow again with the same name, definition and \`basedOn\`, and with \`retry\`: ${JSON.stringify(call)}. It is then saved once. Without \`retry\` it would be another save.`
                        )
                      : Effect.fail(error)
                )
              )
            return {
              workflowId: workflow.id,
              name: shownName(workflow.name),
              version: version.version,
              nextStep:
                version.version === 1
                  ? "It is saved and runs nothing yet. The engineer can enable it from the Workflows page; no agent can."
                  : `It is saved. Where an earlier version is enabled, that one goes on running until the engineer accepts version ${version.version} on the Workflows page. They can also enable it from there; no agent can.`
            }
          })
        ),
      get_workflow: ({ id, name: named, version: wanted, fromStep, step: stepId, from }) =>
        read(
          Effect.gen(function* () {
            if ((id === undefined) === (named === undefined))
              return yield* fail("Give either the workflow's `id` or its `name`.")
            const { workflow, version } = yield* coordinator.manager((client) =>
              Effect.gen(function* () {
                let workflowId = id
                if (named !== undefined) {
                  const { workflows } = yield* client.ListWorkflows({})
                  const key = workflowNameKey(named)
                  workflowId = workflows.find(({ name }) => workflowNameKey(name) === key)?.id
                }
                if (workflowId === undefined)
                  return yield* fail(
                    `There is no workflow named ${JSON.stringify(named?.slice(0, 200))}. list_workflows gives the names there are.`
                  )
                return yield* client.GetWorkflow({
                  workflowId,
                  ...(wanted === undefined ? {} : { version: wanted })
                })
              })
            )
            const saved = savedDefinition(version.body)
            if (Option.isNone(saved))
              return yield* fail(
                `Version ${version.version} of ${shownName(workflow.name)} uses features this Agent Manager does not know, and cannot be read here.`
              )
            // As the Coordinator sent it, with any part this build does not know.
            const { name, ...definition } = saved.value
            const { author } = version
            const head = {
              workflow: shownWorkflow(workflow),
              version: {
                version: version.version,
                name: shownName(name),
                author: { ...author, name: shownName(author.name) },
                session: version.session,
                createdAt: version.createdAt
              }
            }
            if (stepId === undefined)
              return { ...head, ...showDefinition(head, definition, fromStep) }
            const found = definition.steps.find((step) => isObject(step) && step.id === stepId)
            if (found === undefined)
              return yield* fail(
                `Version ${version.version} of ${shownName(workflow.name)} has no step ${JSON.stringify(stepId.slice(0, 200))}. Read it without \`step\` to see its steps.`
              )
            return { ...head, ...showStep(head, found, from) }
          })
        ),
      list_workflows: ({ after }) =>
        read(
          coordinator
            .manager((client) => client.ListWorkflows({}))
            .pipe(Effect.map(({ workflows }) => libraryPage(workflows, after)))
        ),
      write_note: (input) =>
        write(
          writeEntry("write_note")(input.workstreamId, { type: "note", text: input.text }, input)
        ).pipe(Effect.map(({ entry }) => ({ entry }))),
      write_report: (input) =>
        write(
          writeEntry("write_report")(
            input.workstreamId,
            { type: "report", text: input.text },
            input
          )
        ).pipe(Effect.map(({ entry }) => ({ entry }))),
      write_decision: (input) =>
        write(
          writeEntry("write_decision")(
            input.workstreamId,
            {
              type: "decision",
              choice: input.choice,
              optionsRejected: input.optionsRejected,
              rationale: input.rationale,
              authority: input.authority,
              ...(input.sourceTrust ? { sourceTrust: input.sourceTrust } : {}),
              needsReview: input.needsReview,
              supersedes: input.supersedes ?? [],
              links: linkInputs(input.links ?? [])
            },
            input
          )
        ).pipe(Effect.map(({ entry }) => ({ entry }))),
      write_check: (input) =>
        write(
          Effect.gen(function* () {
            const { sessionId, agent } = yield* McpCaller
            const found = yield* checkerStore.run(sessionId)
            if (Option.isNone(found)) return yield* fail("Only a checker session writes checks.")
            const run = found.value
            if (run.checkId !== null) return yield* fail(alreadyChecked)
            const given = new Set(run.decisionIds)
            const named = input.results.map(({ decisionId }) => decisionId)
            const others = named.filter((id) => !given.has(id))
            if (others.length > 0)
              return yield* fail(
                `Nothing was written: you were not given ${others.join(", ")} to check. Give a result for each decision you were given, and for no other.`
              )
            const missing = run.decisionIds.filter((id) => !named.includes(id))
            if (missing.length > 0)
              return yield* fail(
                `Nothing was written: there is no result for ${missing.join(", ")}. Give one for each decision you were given.`
              )
            // Only the approved decisions this checker was given (0003): the
            // Coordinator does not know what it was given.
            const stale = input.stale ?? []
            const judged = new Set(run.staleIds)
            const verdicts = stale.map(({ decisionId }) => decisionId)
            const notGiven = verdicts.filter((id) => !judged.has(id))
            if (notGiven.length > 0)
              return yield* fail(
                `Nothing was written: you were not given ${notGiven.join(", ")} to judge as stale. Give a stale verdict for each approved decision you were given, and for no other.`
              )
            const unjudged = run.staleIds.filter((id) => !verdicts.includes(id))
            if (unjudged.length > 0)
              return yield* fail(
                `Nothing was written: there is no stale verdict for ${unjudged.join(", ")}. Give one for each approved decision you were given.`
              )
            const entry = yield* checked(CheckEntryInput, {
              type: "check",
              checkedTurn: { id: run.reportingSessionId, turn: run.turn },
              results: input.results.map(({ decisionId, result, reason }) => ({
                decisionId,
                result,
                reason
              })),
              ...(stale.length === 0
                ? {}
                : {
                    stale: stale.map(({ decisionId, verdict, reason }) => ({
                      decisionId,
                      verdict,
                      reason
                    }))
                  }),
              undeclared: input.undeclared
            })
            const turn = yield* currentTurn(sessionId)
            const send = (sent: CheckEntryInput) =>
              coordinator
                .manager((client) =>
                  client.WriteSessionCheck({
                    session: { id: sessionId, turn },
                    agent: authorNames[agent] ?? agent,
                    workstreamId: run.workstreamId,
                    entry: sent,
                    // One key for the run: a checker writes one check, and a
                    // second, different one is refused (decision-review 0013).
                    idempotencyKey: checkKey(run.turn)
                  })
                )
                .pipe(Effect.catchTag("IdempotencyKeyReused", () => fail(alreadyChecked)))
            // A decision a person reviewed, or a check made stale, since the
            // checker was given it takes no verdict (0008): the Coordinator
            // refuses the whole check for it. Leave out exactly that verdict
            // and write the rest, under the same key; a refused write keeps
            // none. Anything else, an unconfirmed write included, fails as it
            // was, for the checker to retry it as it was.
            const sendKept = (
              sent: CheckEntryInput
            ): Effect.Effect<
              {
                readonly written: Effect.Success<ReturnType<typeof send>>
                readonly sent: CheckEntryInput
              },
              Effect.Error<ReturnType<typeof send>>
            > =>
              send(sent).pipe(
                Effect.map((written) => ({ written, sent })),
                Effect.catchTag("InvalidDecisionReference", (error) => {
                  const kept = (sent.stale ?? []).filter(
                    ({ decisionId }) => decisionId !== error.entryId
                  )
                  if (
                    (error.problem !== "not_approved" && error.problem !== "stale") ||
                    kept.length === (sent.stale ?? []).length
                  )
                    return Effect.fail(error)
                  const { stale: _, ...rest } = sent
                  return sendKept(kept.length === 0 ? rest : { ...rest, stale: kept })
                })
              )
            const { written } = yield* sendKept(entry)
            // The Coordinator answers a repeat of the key with the first
            // check, whatever this one said: another one is not written. That
            // first may be this one with refused verdicts left out, when an
            // answer was lost: the same check still.
            if (!sameCheck(written.entry.body, entry)) return yield* fail(alreadyChecked)
            // The check is written: what fails here only keeps the session
            // from knowing, and it then says that it wrote none.
            yield* checkerStore
              .markChecked(sessionId, written.entry.id)
              .pipe(Effect.ignore({ log: true }))
            return { entry: written.entry }
          })
        ),
      create_workstream: (input) =>
        write(
          Effect.gen(function* () {
            const { sessionId } = yield* McpCaller
            const asked = yield* checked(NewSessionWorkstream, {
              title: input.title,
              ...(input.brief === undefined ? {} : { brief: input.brief }),
              ...(input.links === undefined ? {} : { links: linkInputs(input.links) })
            })
            // Nothing is written before the first prompt, though the key no
            // longer needs the turn.
            yield* currentTurn(sessionId)
            const { workstream } = yield* coordinator.manager((client) =>
              client.CreateSessionWorkstream({
                sessionId,
                ...asked,
                idempotencyKey: writeKey("create_workstream", input)
              })
            )
            return { workstream }
          })
        )
    })
  })
)
