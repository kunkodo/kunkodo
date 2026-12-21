import {
  deriveDecisionStates,
  type Entry,
  EntryId,
  type ProjectId,
  type SessionId,
  Turn,
  WorkstreamId
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { element } from "./KunkodoXml.ts"

// Which approved decisions a turn touched (evidence-pointers-jira 0003,
// 0010): the files the turn changed, against the files in each approved
// decision's evidence, within one project. And the notice that names them
// in the session's next prompt.

/**
 * The paths in `git diff-tree -r --name-status -z` output: both sides of a
 * rename or copy. Output cut short, or a record that cannot be read, is
 * `cut`: the paths read so far are still compared.
 */
export function changedPathsOf(output: string, dropped: number) {
  const fields = output.split("\0")
  fields.pop() // A terminator or the last, incomplete field.
  const paths = new Set<string>()
  let cut = dropped > 0
  let index = 0
  while (index < fields.length) {
    const status = fields[index++] ?? ""
    const moved = status.startsWith("R") || status.startsWith("C")
    const names = fields.slice(index, index + (moved ? 2 : 1))
    index += moved ? 2 : 1
    if (!/^[ACDMRTUX]/.test(status) || names.length < (moved ? 2 : 1)) {
      cut = true
      break
    }
    for (const name of names) if (name !== "") paths.add(name)
  }
  return { paths: paths as ReadonlySet<string>, cut }
}

/** An approved decision that may be judged stale, and the evidence it rests on. */
export interface Judged {
  readonly decision: Entry
  readonly evidence: Entry & { readonly body: { readonly type: "evidence" } }
}

/**
 * The decisions among the entries (in log order) that are `approved` now
 * and have evidence, each with its evidence. A decision the session wrote
 * in the turn or later is left out: a turn upends only what came before it,
 * and the Coordinator refuses a verdict on it (0008).
 */
export const approvedWithEvidence = (
  entries: ReadonlyArray<Entry>,
  sessionId: SessionId,
  turn: number
): ReadonlyMap<EntryId, Judged> => {
  const states = deriveDecisionStates(entries)
  const evidence = new Map<EntryId, Judged["evidence"]>()
  for (const entry of entries) {
    const { body } = entry
    if (body.type !== "evidence") continue
    for (const id of [...body.decisions, ...body.lateDecisions])
      evidence.set(id, { ...entry, body })
  }
  const judged = new Map<EntryId, Judged>()
  for (const decision of entries) {
    if (decision.body.type !== "decision") continue
    if (states.get(decision.id)?.status !== "approved") continue
    if (decision.session?.id === sessionId && decision.session.turn >= turn) continue
    const found = evidence.get(decision.id)
    if (found !== undefined) judged.set(decision.id, { decision, evidence: found })
  }
  return judged
}

/** What a turn touched of one decision: the files of its evidence that the turn changed. */
export const Touch = Schema.Struct({
  decisionId: EntryId,
  files: Schema.Array(Schema.String)
})
export type Touch = typeof Touch.Type

/**
 * The approved decisions whose evidence names a file the turn changed, in
 * log order, compared only with evidence of the same project. A rename
 * counts by either of its paths, on both sides.
 */
export const touchedDecisions = (input: {
  readonly entries: ReadonlyArray<Entry>
  readonly sessionId: SessionId
  readonly turn: number
  readonly projectId: ProjectId
  readonly changed: ReadonlySet<string>
}): Array<Judged & Touch> => {
  const touched = []
  for (const judged of approvedWithEvidence(input.entries, input.sessionId, input.turn).values()) {
    const { body } = judged.evidence
    if (body.project !== input.projectId) continue
    const files = new Set<string>()
    for (const { path, previousPath } of body.files)
      for (const name of [path, previousPath])
        if (name !== undefined && input.changed.has(name)) files.add(name)
    if (files.size > 0)
      touched.push({ ...judged, decisionId: judged.decision.id, files: [...files].toSorted() })
  }
  return touched
}

/** The most decisions a notice names; the rest are counted. */
export const maxNoticeDecisions = 20
/** The most files named for one decision. */
const maxNoticeFiles = 10
/** The most of a decision's choice quoted. */
const maxNoticeChoice = 300

/**
 * A notice to a session that one of its turns touched approved decisions
 * (0003): kept until its next prompt is given it.
 */
export const StaleNotice = Schema.Struct({
  workstreamId: WorkstreamId,
  turn: Turn,
  decisions: Schema.Array(
    Schema.Struct({
      decisionId: EntryId,
      choice: Schema.String,
      files: Schema.Array(Schema.String),
      /** Files past `maxNoticeFiles`, counted. */
      moreFiles: Schema.Natural
    })
  )
})
export type StaleNotice = typeof StaleNotice.Type

export const noticeOf = (
  workstreamId: WorkstreamId,
  turn: number,
  touched: ReadonlyArray<{ readonly decision: Entry; readonly files: ReadonlyArray<string> }>
): StaleNotice => ({
  workstreamId,
  turn,
  decisions: touched.map(({ decision, files }) => {
    const choice = decision.body.type === "decision" ? decision.body.choice : ""
    return {
      decisionId: decision.id,
      choice:
        choice.length <= maxNoticeChoice
          ? choice
          : `${choice.slice(0, maxNoticeChoice).replace(/[\uD800-\uDBFF]$/, "")}…`,
      files: files.slice(0, maxNoticeFiles),
      moreFiles: Math.max(files.length - maxNoticeFiles, 0)
    }
  })
})

/**
 * The text of the notices a prompt carries, in the manager's context: one
 * instruction, then one escaped element per decision, by the turn that
 * touched it. At most `maxNoticeDecisions` are named; the rest are counted.
 */
export const staleNoticeText = (notices: ReadonlyArray<StaleNotice>): string | undefined => {
  const all = notices.flatMap(({ workstreamId, turn, decisions }) =>
    decisions.map((decision) => ({ workstreamId, turn, ...decision }))
  )
  if (all.length === 0) return undefined
  const named = all.slice(0, maxNoticeDecisions)
  return [
    "Your recent work changed files that approved decisions rest on: files in the evidence of the turns that wrote them. They are below, each with the turn of yours that changed them and those files. If a turn changed what one of these decisions records, supersede it: write a decision that supersedes it and says what holds now. If its choice still holds, as after a refactor that keeps it, nothing is needed.",
    ...named.map(({ workstreamId, turn, decisionId, choice, files, moreFiles }) =>
      element(
        "kunkodo-touched-decision",
        {
          id: decisionId,
          workstream: workstreamId,
          turn: String(turn),
          files: files.join(", ") + (moreFiles === 0 ? "" : ` and ${moreFiles} more`)
        },
        choice
      )
    ),
    ...(all.length === named.length
      ? []
      : [
          `${all.length - named.length} more approved decisions were touched too: get_workstream lists the workstream's decisions.`
        ])
  ].join("\n\n")
}
