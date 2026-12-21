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
 * evidenced decisions in `workstreamId`, its own turn's and, when `late`,
 * the previous turn's that came after that turn's capture (0009).
 */
export const StaleTouch = Schema.Struct({
  turn: Turn,
  workstreamId: WorkstreamId,
  sourceSessionId: SessionId,
  sourceTurn: Turn,
  late: Schema.Boolean,
  files: Schema.Array(Schema.String)
})
export type StaleTouch = typeof StaleTouch.Type

type EvidenceEntry = Entry & { readonly body: Extract<Entry["body"], { type: "evidence" }> }

/**
 * The decisions a boundary evidenced: those its evidence entry lists, once
 * written. Before that, as the evidence worker will list them: the session's
 * decisions of that turn and, for a late boundary, those of the turn before
 * that no evidence lists yet.
 */
export const decisionsOfBoundary = (
  entries: ReadonlyArray<Entry>,
  sessionId: SessionId,
  turn: number,
  late: boolean
): ReadonlyArray<EntryId> => {
  const listed = new Set<EntryId>()
  for (const { body } of entries) {
    if (body.type !== "evidence" || body.turn.id !== sessionId) continue
    if (body.turn.turn === turn) return [...body.decisions, ...body.lateDecisions]
    for (const id of [...body.decisions, ...body.lateDecisions]) listed.add(id)
  }
  return entries.flatMap(({ id, body, session }) =>
    body.type === "decision" &&
    session?.id === sessionId &&
    (session.turn === turn || (late && session.turn === turn - 1 && !listed.has(id)))
      ? [id]
      : []
  )
}

/** An approved decision a turn touched, with what the record has of it. */
export interface Touched {
  readonly workstreamId: WorkstreamId
  readonly decision: Entry
  /** Its evidence entry, unless it is not written yet. */
  readonly evidence: EvidenceEntry | undefined
  /** The session's turns that touched it. */
  readonly turns: ReadonlyArray<number>
  /** The files touched, sorted. */
  readonly files: ReadonlyArray<string>
}

/**
 * The decisions among the touches that are `approved` now, by the
 * workstream's entries (in log order), each once with every turn and file
 * that touched it, in log order. A decision the session wrote in the turn
 * that touched it or later is left out: a turn upends only what came before
 * it, and the Coordinator refuses a verdict on it (0008).
 */
export const judgeTouches = (
  entries: ReadonlyArray<Entry>,
  sessionId: SessionId,
  touches: ReadonlyArray<StaleTouch>
): Array<Touched> => {
  const states = deriveDecisionStates(entries)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const evidence = new Map<EntryId, EvidenceEntry>()
  for (const entry of entries) {
    const { body } = entry
    if (body.type !== "evidence") continue
    for (const id of [...body.decisions, ...body.lateDecisions])
      evidence.set(id, { ...entry, body })
  }
  const found = new Map<
    EntryId,
    { turns: Set<number>; files: Set<string>; workstreamId: WorkstreamId }
  >()
  for (const touch of touches) {
    for (const id of decisionsOfBoundary(
      entries,
      touch.sourceSessionId,
      touch.sourceTurn,
      touch.late
    )) {
      const decision = byId.get(id)
      if (decision === undefined || states.get(id)?.status !== "approved") continue
      if (decision.session?.id === sessionId && decision.session.turn >= touch.turn) continue
      const known = found.get(id) ?? {
        turns: new Set(),
        files: new Set(),
        workstreamId: touch.workstreamId
      }
      known.turns.add(touch.turn)
      for (const file of touch.files) known.files.add(file)
      found.set(id, known)
    }
  }
  return entries.flatMap((decision) => {
    const known = found.get(decision.id)
    return known === undefined
      ? []
      : [
          {
            workstreamId: known.workstreamId,
            decision,
            evidence: evidence.get(decision.id),
            turns: [...known.turns].toSorted((a, b) => a - b),
            files: [...known.files].toSorted()
          }
        ]
  })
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
 * turns that touched it and the files. At most `maxNoticeDecisions` are
 * named; the rest are counted.
 */
export const staleNoticeText = (touched: ReadonlyArray<Touched>): string | undefined => {
  if (touched.length === 0) return undefined
  const named = touched.slice(0, maxNoticeDecisions)
  return [
    "Your recent work changed files that approved decisions rest on: files the turns that wrote them changed. They are below, each with the turns of yours that changed them and those files. If a turn changed what one of these decisions records, supersede it: write a decision that supersedes it and says what holds now. If its choice still holds, as after a refactor that keeps it, nothing is needed.",
    ...named.map(({ workstreamId, decision, turns, files }) =>
      element(
        "kunkodo-touched-decision",
        {
          id: decision.id,
          workstream: workstreamId,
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
