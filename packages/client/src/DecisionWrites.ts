import type { Entry, EntryId, PersonEntryInput } from "@kunkodo/protocol"
import { Schema, SchemaIssue } from "effect"
import type { Coordinator } from "./WorkstreamCollections.ts"

type WriteEntry = Parameters<Coordinator["WriteEntry"]>[0]
type WriteIdentity = Omit<WriteEntry, "entry" | "seenThrough" | "tellAgent">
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
  readonly input: WriteIdentity &
    Pick<WriteEntry, "seenThrough" | "tellAgent"> & {
      readonly entry: Extract<PersonEntryInput, { type: "decision" | "review" }>
    }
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
      tellAgent,
      entry: { type: "review", verdict, targets: [...targets], text }
    }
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
      tellAgent,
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
    }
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
