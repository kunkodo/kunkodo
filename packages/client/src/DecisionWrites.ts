import type { Entry, EntryId, PersonEntryInput } from "@kunkodo/protocol"
import { Schema, SchemaIssue } from "effect"
import type { Coordinator } from "./WorkstreamCollections.ts"

type WriteEntry = Parameters<Coordinator["WriteEntry"]>[0]
type WriteIdentity = Omit<WriteEntry, "entry">
type PersonDecision = Extract<PersonEntryInput, { type: "decision" }>

export type ReviewDecisionsInput = WriteIdentity &
  Pick<Extract<PersonEntryInput, { type: "review" }>, "verdict" | "targets"> & {
    readonly text?: string
    readonly tellAgent?: boolean
  }

export type ReviewDecisionInput = Omit<ReviewDecisionsInput, "targets"> & {
  readonly decisionId: EntryId
}

export type WriteDecisionInput = WriteIdentity &
  Pick<PersonDecision, "choice" | "rationale" | "authority" | "sourceTrust"> &
  Partial<Pick<PersonDecision, "optionsRejected" | "supersedes" | "links">> & {
    readonly tellAgent?: boolean
  }

export interface DecisionSubmission {
  readonly input: WriteIdentity & {
    readonly entry: Extract<PersonEntryInput, { type: "decision" | "review" }>
  }
  readonly tellAgent: boolean
  /**
   * The entry feed's last cursor when the engineer submitted it: the reviews
   * they had seen. Set by the client.
   */
  readonly seenThrough?: number
}

export function reviewSubmission({
  verdict,
  targets,
  text = "",
  tellAgent = true,
  idempotencyKey,
  workstreamId
}: ReviewDecisionsInput): DecisionSubmission {
  return {
    input: {
      idempotencyKey,
      workstreamId,
      entry: { type: "review", verdict, targets: [...targets], text }
    },
    tellAgent
  }
}

export function decisionSubmission({
  choice,
  rationale,
  authority,
  optionsRejected = "",
  sourceTrust,
  supersedes = [],
  links = [],
  tellAgent = true,
  idempotencyKey,
  workstreamId
}: WriteDecisionInput): DecisionSubmission {
  return {
    input: {
      idempotencyKey,
      workstreamId,
      entry: {
        type: "decision",
        choice,
        rationale,
        authority,
        ...(authority === "externally-informed" && sourceTrust !== undefined && sourceTrust !== ""
          ? { sourceTrust }
          : {}),
        optionsRejected,
        supersedes: [...supersedes],
        links: links.map((link) => ({ ...link })),
        needsReview: false
      }
    },
    tellAgent
  }
}

export interface WrittenDecisionEntry {
  readonly entry: Entry
  readonly cursor: number
}

/** Only an exact retry under the same key can recover a missing receipt. */
export type DecisionWriteResult =
  | (WrittenDecisionEntry & { readonly confirmation: "confirmed" | "sent-but-unconfirmed" })
  | {
      readonly confirmation: "sent-but-unconfirmed"
      readonly entry?: never
      readonly cursor?: never
      readonly cause: unknown
    }

export type DecisionWriteState = DecisionSubmission &
  (
    | { readonly status: "sending" }
    | { readonly status: "confirmed"; readonly answer: WrittenDecisionEntry }
    | {
        readonly status: "sent-but-unconfirmed"
        readonly answer?: WrittenDecisionEntry
        readonly cause?: unknown
      }
    | { readonly status: "failed"; readonly cause: unknown }
  )

/** Each target of a review has the same action, keyed by the submitted review. */
export function pendingDecisionReviews(writes: Iterable<DecisionWriteState>) {
  const byDecision = new Map<EntryId, DecisionWriteState[]>()
  for (const write of writes) {
    if (write.status !== "sending" && write.status !== "sent-but-unconfirmed") continue
    const entry = write.input.entry
    if (entry.type !== "review") continue
    for (const id of entry.targets) {
      const before = byDecision.get(id)
      if (before) before.push(write)
      else byDecision.set(id, [write])
    }
  }
  return byDecision
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Issue paths use the form fields, preserving indices within reference and link lists. */
export function decisionFieldIssues(cause: unknown) {
  if (!(cause instanceof Schema.SchemaError)) return []
  return formatIssues(cause.issue).issues.map(({ path, message }) => {
    const fields = (path ?? []).map((part) => (typeof part === "object" ? part.key : part))
    return { path: fields[0] === "entry" ? fields.slice(1) : fields, message }
  })
}

/**
 * Whether a review was overtaken: a person reviewed one of its decisions in
 * the log after the engineer submitted it, from this client or another, with
 * anything but this review's own verdict, targets and text, and no review
 * identical to it since. Sending it again would put the older verdict over
 * the newer one, so it is never retried, by the engineer or by recovery; they
 * dismiss it and review anew. An identical review may be this one's own write,
 * which a retry under its key only finds, so it does not count.
 */
export function reviewOvertaken(
  write: Pick<DecisionWriteState, "input" | "seenThrough">,
  rows: Iterable<{ readonly cursor: number } & Entry>
): boolean {
  const { entry } = write.input
  if (entry.type !== "review" || write.seenThrough === undefined) return false
  const seen = write.seenThrough
  let newer = false
  for (const row of rows) {
    const body = row.body
    if (row.cursor <= seen || row.author.type !== "person" || body.type !== "review") continue
    if (!body.targets.some((id) => entry.targets.includes(id))) continue
    const same =
      body.verdict === entry.verdict &&
      body.text === entry.text &&
      body.targets.length === entry.targets.length &&
      body.targets.every((id, at) => id === entry.targets[at])
    // Possibly this review's own write: a retry under its key only finds it,
    // whatever came after.
    if (same) return false
    newer = true
  }
  return newer
}

/** A retry refused because a newer review of its decisions is in the log (`reviewOvertaken`). */
export class ReviewOvertaken extends Schema.TaggedError<
  ReviewOvertaken,
  { readonly brand: unique symbol }
>()("ReviewOvertaken", { idempotencyKey: Schema.String }) {}
