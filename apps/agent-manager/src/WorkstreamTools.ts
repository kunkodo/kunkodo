import {
  Attachment,
  DecisionReviewReason,
  DecisionStatus,
  EntryId,
  OutlinedEntry,
  Workstream
} from "@kunkodo/protocol"
import { Schema } from "effect"
import {
  bytesOf,
  cutText,
  fits,
  isObject,
  type Json,
  maxAnswerBytes,
  maxOutlined,
  outline,
  TextPart,
  textPart
} from "./ToolAnswers.ts"

// What `get_workstream` answers with: a workstream's record in pages, each as
// much as an agent is shown of one answer (workflows 0024).

const DecisionView = Schema.Struct({
  status: DecisionStatus,
  supersededBy: Schema.Array(EntryId),
  reviewedBy: Schema.Array(EntryId),
  needsReview: Schema.Boolean,
  reviewReasons: Schema.Array(DecisionReviewReason)
})

/**
 * An entry, and for a decision its status as derived from the log. Evidence
 * comes outlined, without its patch and hunks (evidence-pointers-jira 0017).
 */
export const EntryView = Schema.Struct({
  entry: OutlinedEntry,
  decision: Schema.optionalKey(DecisionView)
})
export type EntryView = typeof EntryView.Type

/** What is too long for an answer, in place of it: `cutId` reads it in full. */
const CutItem = Schema.Struct({
  cutId: Schema.String,
  kind: Schema.String,
  /** Of a decision. */
  status: Schema.optionalKey(DecisionStatus),
  needsReview: Schema.optionalKey(Schema.Boolean),
  outline: Schema.Json
})
type CutItem = typeof CutItem.Type

export const WorkstreamAnswer = Schema.Struct({
  workstream: Schema.optionalKey(Schema.Union([Workstream, CutItem])),
  sessions: Schema.optionalKey(Schema.Array(Attachment)),
  sessionCount: Schema.optionalKey(Schema.Natural),
  entries: Schema.optionalKey(Schema.Array(Schema.Union([EntryView, CutItem]))),
  nextEntry: Schema.optionalKey(EntryId),
  item: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(TextPart)
})
type WorkstreamAnswer = typeof WorkstreamAnswer.Type

/** How many sessions a page names: the last ones put in the workstream. */
const shownSessions = 10
/** How many of a long list's items an outline shows. */
const outlinedItems = 10

// As the agent gets them: a body this build does not know as it was sent.
const encodeView = Schema.encodeSync(Schema.toCodecJson(EntryView))
const encodeWorkstream = Schema.encodeSync(Schema.toCodecJson(Workstream))

const outlineItem = (value: Json): Json => {
  const outlined = outline(value, outlinedItems)
  return bytesOf(outlined) <= maxOutlined ? outlined : cutText(JSON.stringify(value))
}

const cutEntry = ({ entry, decision }: EntryView, json: Json): CutItem => ({
  cutId: entry.id,
  kind: entry.body.type,
  ...(decision === undefined ? {} : { status: decision.status, needsReview: decision.needsReview }),
  outline: outlineItem(isObject(json) ? json.entry! : json)
})

interface WorkstreamRecord {
  readonly workstream: Workstream
  readonly sessions: ReadonlyArray<Attachment>
  readonly entries: ReadonlyArray<EntryView>
}

/**
 * The entries from the one at `from` on, in log order, as many as fit. The
 * first page, without `from`, has the workstream and its last sessions before
 * them, and may have room for no entry. One that no page has room for is
 * outlined, so every other page has at least one.
 */
export const workstreamPage = (
  { workstream, sessions, entries }: WorkstreamRecord,
  from?: number
): WorkstreamAnswer => {
  const json = encodeWorkstream(workstream)
  const head: WorkstreamAnswer =
    from !== undefined
      ? {}
      : {
          workstream:
            bytesOf(json) <= maxOutlined
              ? workstream
              : { cutId: workstream.id, kind: "workstream", outline: outlineItem(json) },
          sessions: sessions.slice(-shownSessions),
          sessionCount: sessions.length
        }
  // Every id is as long as this one.
  const frame = { entries: [], nextEntry: workstream.id }
  const room = maxAnswerBytes - bytesOf(frame)
  let left = maxAnswerBytes - bytesOf({ ...head, ...frame })
  const shown: Array<EntryView | CutItem> = []
  for (const view of entries.slice(from)) {
    const encoded = encodeView(view)
    // With the comma before the next one.
    const whole = bytesOf(encoded) + 1
    const item = whole <= room ? view : cutEntry(view, encoded)
    left -= whole <= room ? whole : bytesOf(item) + 1
    if (left < 0) return { ...head, entries: shown, nextEntry: view.entry.id }
    shown.push(item)
  }
  return { ...head, entries: shown }
}

/**
 * One entry, or the workstream, in full: `item` where it fits, otherwise its
 * JSON in parts.
 */
export const workstreamItem = (
  { workstream, entries }: WorkstreamRecord,
  id: string,
  from = 0
): WorkstreamAnswer | undefined => {
  const view = entries.find(({ entry }) => entry.id === id)
  if (view === undefined && id !== workstream.id) return undefined
  const item: Json = view === undefined ? encodeWorkstream(workstream) : encodeView(view)
  if (from === 0 && fits({ item })) return { item }
  return { text: textPart(JSON.stringify(item), from, maxAnswerBytes - bytesOf({ text: 0 })) }
}
