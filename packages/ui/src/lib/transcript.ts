import {
  compareEntries,
  withPendingAnswer,
  type PendingAction,
  type TranscriptEntry
} from "@kunkodo/client"
import type { PermissionOption, Question, QuestionAnswer } from "@kunkodo/protocol"

export function transcriptItems(
  finished: readonly TranscriptEntry[],
  inFlight: readonly TranscriptEntry[],
  pending: readonly PendingAction[]
): TranscriptEntry[] {
  const byId = new Map(inFlight.map((entry) => [entry.id, entry]))
  for (const entry of finished) byId.set(entry.id, entry)
  for (const action of pending) {
    if (action.type === "pending_prompt") byId.set(action.id, action)
  }
  const ordered = [...byId.values()].toSorted(compareEntries)
  const questions = new Set<string>()
  const planTools = new Set<string>()
  const planRows = new Map<string, string>()
  const hiddenPlans = new Set<string>()
  // The request shown for a call, by what stands for it: a cut is marked on
  // what is shown, so a hidden entry's goes to the request in its place.
  const requestOf = new Map<string, string>()
  for (const entry of ordered) {
    if (entry.type === "question") {
      questions.add(entry.request.id)
      requestOf.set(entry.request.id, entry.id)
    }
    if (entry.type === "plan" && entry.plan.type === "markdown") {
      planRows.set(entry.plan.content, entry.id)
    }
    if (entry.type === "permission" && entry.request.subject.type === "tool_call") {
      const { toolCall } = entry.request.subject
      if (toolCall.name !== "ExitPlanMode") continue
      planTools.add(toolCall.toolCallId)
      requestOf.set(toolCall.toolCallId, entry.id)
      if (entry.resolution) continue
      for (const block of toolCall.content ?? []) {
        if (block.type !== "content" || block.content.type !== "text") continue
        const duplicate = planRows.get(block.content.text)
        if (duplicate) {
          hiddenPlans.add(duplicate)
          requestOf.set(duplicate, entry.id)
        }
      }
    }
  }
  /** What hides the entry: the key of the request shown in its place. */
  const hiddenBy = (entry: TranscriptEntry): string | undefined => {
    if (entry.type === "plan") return hiddenPlans.has(entry.id) ? entry.id : undefined
    if (entry.type !== "tool_call") return undefined
    if (entry.questionId && questions.has(entry.questionId)) return entry.questionId
    return planTools.has(entry.toolCallId) ? entry.toolCallId : undefined
  }
  const cuts = new Map<string, number>()
  const shown = ordered.filter((entry) => {
    const key = hiddenBy(entry)
    if (key === undefined) return true
    const request = requestOf.get(key)
    if (entry.cut !== undefined && request !== undefined)
      cuts.set(request, (cuts.get(request) ?? 0) + entry.cut)
    return false
  })
  if (cuts.size === 0) return shown
  return shown.map((entry) => {
    const cut = cuts.get(entry.id)
    return cut === undefined ? entry : { ...entry, cut: (entry.cut ?? 0) + cut }
  })
}

export type AnswerEntry = Extract<TranscriptEntry, { type: "permission" | "question" }>
export type AnswerFeedback =
  | { readonly status: "sending" | "sent-but-unconfirmed"; readonly action: PendingAction }
  | { readonly status: "failed"; readonly message: string }

export const answerEntry = <Entry extends AnswerEntry>(
  entry: Entry,
  pending: readonly PendingAction[],
  feedback?: AnswerFeedback
) => {
  const optimistic =
    feedback && feedback.status !== "failed" ? [feedback.action, ...pending] : pending
  const shown = withPendingAnswer(entry, optimistic) as Entry
  const resolution = shown.resolution
  if (resolution?.cursor !== undefined) {
    return {
      entry: shown,
      status: resolution.outcome.outcome === "cancelled" ? "Closed without an answer" : "Confirmed"
    }
  }
  if (resolution !== undefined) {
    return {
      entry: shown,
      status:
        feedback?.status === "sent-but-unconfirmed"
          ? "Sent, awaiting confirmation"
          : "Sending answer…"
    }
  }
  return { entry: shown, status: undefined }
}

export function questionAnswer(
  question: Question,
  selected: readonly number[],
  text: string
): QuestionAnswer | undefined {
  const other = question.allowOther && text.trim() ? text.trim() : undefined
  const count = selected.length + Number(other !== undefined)
  if (count === 0 || (!question.multiSelect && count !== 1)) return undefined
  return other === undefined ? { selected } : { selected, other }
}

export const permissionLabel = (option: PermissionOption, plan: boolean) =>
  !plan && option.kind === "allow_always" && !/\bfor this session\b/i.test(option.name)
    ? `${option.name} (for this session)`
    : option.name

export const words = (value: string): string =>
  value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase())
