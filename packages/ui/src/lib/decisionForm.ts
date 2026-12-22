import type { WriteDecisionInput } from "@kunkodo/client"
import type { EntryId } from "@kunkodo/protocol"
import type { DecisionFields } from "./decisionReview.ts"
import { type LinkDraft, type LinkRecogniser, linksFromDrafts } from "./links.ts"

/** The authorities an engineer's decision can be made on, in the form's order. */
export const authorities = ["own-call", "instructed", "externally-informed"] as const
export type Authority = (typeof authorities)[number]

/** What the decision form holds while the engineer writes it. */
export interface DecisionDraft {
  readonly choice: string
  readonly optionsRejected: string
  readonly rationale: string
  readonly authority: Authority
  /** Kept while another authority is chosen, and sent only with an externally informed one. */
  readonly sourceTrust: string
  readonly supersedes: ReadonlyArray<EntryId>
  readonly links: ReadonlyArray<LinkDraft>
  /** Whether the agents of the decisions it supersedes are told. */
  readonly tellAgent: boolean
}

export const emptyDecision: DecisionDraft = {
  choice: "",
  optionsRejected: "",
  rationale: "",
  authority: "own-call",
  sourceTrust: "",
  supersedes: [],
  links: [],
  tellAgent: true
}

/**
 * The form to supersede a decision: the draft open already, with the decision
 * added to what it supersedes and all else as the engineer left it, or a new
 * one. "Tell the agent" is on in a new one.
 */
export const withSupersede = (draft: DecisionDraft | undefined, id: EntryId): DecisionDraft => {
  const base = draft ?? emptyDecision
  return base.supersedes.includes(id) ? base : { ...base, supersedes: [...base.supersedes, id] }
}

/**
 * What a save of the draft writes, and the form's own record of it: the
 * choice and rationale trimmed, links without empty rows, and for each link
 * sent the form's row it came from, to word a problem with it.
 */
export const decisionInput = (
  draft: DecisionDraft,
  recognise?: LinkRecogniser
): {
  readonly input: Omit<WriteDecisionInput, "workstreamId" | "idempotencyKey">
  readonly fields: DecisionFields
} => {
  const linkRows = draft.links.flatMap((link, row) => (link.target.trim() === "" ? [] : [row]))
  const choice = draft.choice.trim()
  const rationale = draft.rationale.trim()
  const sourceTrust = draft.sourceTrust.trim()
  return {
    input: {
      choice,
      rationale,
      optionsRejected: draft.optionsRejected,
      authority: draft.authority,
      // The client sends it only with an externally informed authority.
      ...(draft.authority === "externally-informed" && sourceTrust !== "" ? { sourceTrust } : {}),
      supersedes: [...draft.supersedes],
      links: [...linksFromDrafts(draft.links, recognise)],
      tellAgent: draft.supersedes.length > 0 && draft.tellAgent
    },
    fields: { choice, rationale, sourceTrust, linkRows }
  }
}

const sameLinks = (a: ReadonlyArray<LinkDraft>, b: ReadonlyArray<LinkDraft>) =>
  a.length === b.length &&
  a.every(
    (link, at) =>
      link.target === b[at]!.target && link.label === b[at]!.label && link.kind === b[at]!.kind
  )

/** Whether the form holds exactly what it held when a decision was sent. */
export const sameDraft = (a: DecisionDraft, b: DecisionDraft): boolean =>
  a.choice === b.choice &&
  a.optionsRejected === b.optionsRejected &&
  a.rationale === b.rationale &&
  a.authority === b.authority &&
  a.sourceTrust === b.sourceTrust &&
  a.tellAgent === b.tellAgent &&
  a.supersedes.length === b.supersedes.length &&
  a.supersedes.every((id, at) => id === b.supersedes[at]) &&
  sameLinks(a.links, b.links)
