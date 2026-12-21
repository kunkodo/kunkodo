import {
  deriveDecisionStates,
  type Entry,
  type EntryId,
  SessionId,
  Turn,
  WorkstreamId
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { element } from "./KunkodoXml.ts"

// Which approved decisions a turn touched (evidence-pointers-jira 0003,
// 0010, 0011). At each boundary the Agent Manager compares the files the
// turn changed with the files of the earlier boundaries of its own that
// evidenced decisions, in the same project: all local, in the boundary's
// transaction. What overlaps is a touch. The Coordinator's log only says,
// when a touch is used, which decisions the touched boundary evidenced and
// whether each is still approved.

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

/**
 * A touch, as the boundary kept it: the session's turn `turn` changed `files`
 * that the boundary of `sourceTurn` of `sourceSessionId` changed while it
 * evidenced decisions in `workstreamId`. `pending` while that boundary's
 * evidence is not written yet: which decisions it evidences is known only
 * then (0007 puts a late decision in its own turn's entry if it is committed
 * before that entry is written).
 */
export const StaleTouch = Schema.Struct({
  turn: Turn,
  workstreamId: WorkstreamId,
  sourceSessionId: SessionId,
  sourceTurn: Turn,
  files: Schema.Array(Schema.String),
  pending: Schema.Boolean
})
export type StaleTouch = typeof StaleTouch.Type

/** A touch of the session's, by its key: what a checker is given to judge. */
export const TouchKey = Schema.Struct({
  turn: Turn,
  workstreamId: WorkstreamId,
  sourceSessionId: SessionId,
  sourceTurn: Turn
})
export type TouchKey = typeof TouchKey.Type

type EvidenceEntry = Entry & { readonly body: Extract<Entry["body"], { type: "evidence" }> }

/** An approved decision a turn touched, with what the record has of it. */
export interface Touched {
  readonly workstreamId: WorkstreamId
  readonly decision: Entry
  /** Its evidence entry. */
  readonly evidence: EvidenceEntry
  /** The session's turns that touched it. */
  readonly turns: ReadonlyArray<number>
  /** The files touched, sorted. */
  readonly files: ReadonlyArray<string>
}

/**
 * The touches of one workstream judged by its entries (in log order): each
 * touch is resolved by the evidence entry of the boundary it touched, which
 * lists the decisions that boundary evidenced, or by its absence; a touch
 * whose evidence is `pending` is left for later. `touched` names the
 * decisions that are `approved` now, each once with every turn and file
 * that touched it, in log order, never the session's own of the touching
 * turn or later (0008). The log is read once, whatever the number of touches.
 */
export const judgeTouches = (
  entries: ReadonlyArray<Entry>,
  sessionId: SessionId,
  touches: ReadonlyArray<StaleTouch>
): { readonly touched: Array<Touched>; readonly resolved: Array<StaleTouch> } => {
  const states = deriveDecisionStates(entries)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const byBoundary = new Map<string, EvidenceEntry>()
  for (const entry of entries) {
    const { body } = entry
    if (body.type === "evidence")
      byBoundary.set(`${body.turn.id} ${body.turn.turn}`, { ...entry, body })
  }
  const resolved: Array<StaleTouch> = []
  const found = new Map<
    EntryId,
    { turns: Set<number>; files: Set<string>; workstreamId: WorkstreamId; evidence: EvidenceEntry }
  >()
  for (const touch of touches) {
    if (touch.pending) continue
    resolved.push(touch)
    const evidence = byBoundary.get(`${touch.sourceSessionId} ${touch.sourceTurn}`)
    if (evidence === undefined) continue
    for (const id of [...evidence.body.decisions, ...evidence.body.lateDecisions]) {
      const decision = byId.get(id)
      if (decision === undefined || states.get(id)?.status !== "approved") continue
      if (decision.session?.id === sessionId && decision.session.turn >= touch.turn) continue
      const known = found.get(id) ?? {
        turns: new Set(),
        files: new Set(),
        workstreamId: touch.workstreamId,
        evidence
      }
      known.turns.add(touch.turn)
      for (const file of touch.files) known.files.add(file)
      found.set(id, known)
    }
  }
  const touched = entries.flatMap((decision) => {
    const known = found.get(decision.id)
    return known === undefined
      ? []
      : [
          {
            workstreamId: known.workstreamId,
            decision,
            evidence: known.evidence,
            turns: [...known.turns].toSorted((a, b) => a - b),
            files: [...known.files].toSorted()
          }
        ]
  })
  return { touched, resolved }
}

/**
 * The touched decisions in the order a check takes them: those that went
 * longest without a stale verdict first, never judged before any, and in
 * log order among equals. A check takes at most so many, so the ones it
 * leaves out come first the next time.
 */
export const longestUnjudged = <T extends { readonly decision: Entry }>(
  entries: ReadonlyArray<Entry>,
  touched: ReadonlyArray<T>
): Array<T> => {
  const judgedAt = new Map<EntryId, number>()
  entries.forEach(({ body }, index) => {
    if (body.type !== "check") return
    for (const { decisionId } of body.stale ?? []) judgedAt.set(decisionId, index)
  })
  return touched
    .map((item, index) => ({ item, index, at: judgedAt.get(item.decision.id) ?? -1 }))
    .toSorted((a, b) => a.at - b.at || a.index - b.index)
    .map(({ item }) => item)
}

/** The most decisions a notice names; the rest are counted. */
export const maxNoticeDecisions = 20
/** The most files named for one decision. */
const maxNoticeFiles = 10
/** The most of a decision's choice quoted. */
const maxNoticeChoice = 300

const quoted = (choice: string) =>
  choice.length <= maxNoticeChoice
    ? choice
    : `${choice.slice(0, maxNoticeChoice).replace(/[\uD800-\uDBFF]$/, "")}…`

/**
 * The notice a prompt carries in the manager's context (0011): one
 * instruction, then one escaped element per decision, each once, with the
 * turns that touched it and the files. A decision outside the session's
 * `current` workstream is marked `outside`: the session cannot supersede it
 * from there, and is asked to say so instead. With `current` unknown
 * (undefined), nothing is marked and the instruction covers both. At most
 * `maxNoticeDecisions` are named; the rest are counted.
 */
export const staleNoticeText = (
  touched: ReadonlyArray<Pick<Touched, "workstreamId" | "decision" | "turns" | "files">>,
  current: WorkstreamId | null | undefined
): string | undefined => {
  if (touched.length === 0) return undefined
  const named = touched.slice(0, maxNoticeDecisions)
  const outside = (workstreamId: WorkstreamId) => current !== undefined && workstreamId !== current
  const anyOutside = named.some(({ workstreamId }) => outside(workstreamId))
  const elsewhere =
    "you cannot supersede it from this session: say so in your reply or in a report, naming the decision, so that the engineer or a session in its workstream can supersede it"
  return [
    "Your recent work changed files that approved decisions rest on: files the turns that wrote them changed. They are below, each with the turns of yours that changed them and those files.",
    current === undefined
      ? `If a turn changed what one of them records and it is in this session's workstream, supersede it: write a decision that supersedes it and says what holds now. If it is in another workstream, ${elsewhere}.`
      : !anyOutside
        ? "If a turn changed what one of them records, supersede it: write a decision that supersedes it and says what holds now."
        : `Those marked outside="true" are in another workstream than this session's. If a turn changed what one of them records, ${elsewhere}.${named.every(({ workstreamId }) => outside(workstreamId)) ? "" : " For one of this session's workstream, supersede it: write a decision that supersedes it and says what holds now."}`,
    "If its choice still holds, as after a refactor that keeps it, nothing is needed.",
    ...named.map(({ workstreamId, decision, turns, files }) =>
      element(
        "kunkodo-touched-decision",
        {
          id: decision.id,
          workstream: workstreamId,
          outside: outside(workstreamId) ? "true" : undefined,
          turns: turns.join(", "),
          files:
            files.slice(0, maxNoticeFiles).join(", ") +
            (files.length > maxNoticeFiles ? ` and ${files.length - maxNoticeFiles} more` : "")
        },
        quoted(decision.body.type === "decision" ? decision.body.choice : "")
      )
    ),
    ...(touched.length === named.length
      ? []
      : [
          `${touched.length - named.length} more approved decisions were touched too: get_workstream lists the workstream's decisions.`
        ])
  ].join("\n\n")
}
