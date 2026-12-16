import { QuestionRequest, type Question, type QuestionOutcome } from "@kunkodo/protocol"
import { Schema } from "effect"
import type { NativeIds } from "./NativeIds.ts"

const valid = Schema.is(QuestionRequest.fields.questions)

/**
 * Only the driver knows the keys of the agent's answer map or the original
 * labels. The client sees a redacted copy and answers by position. In
 * particular, never use a redacted question or label as the agent's key.
 */
export const questionsFor = (
  ids: NativeIds,
  batch: ReadonlyArray<Question & { readonly key: string }>
) => {
  if (new Set(batch.map((q) => q.key)).size !== batch.length) return undefined
  const questions = batch.map(({ header, question, options, multiSelect, allowOther }) => ({
    header: ids.text(header),
    question: ids.text(question),
    multiSelect,
    allowOther,
    options: options.map(({ label, description, preview }) => ({
      label: ids.text(label),
      description: ids.text(description),
      ...(preview !== undefined ? { preview: ids.text(preview) } : {})
    }))
  }))
  if (!valid(questions)) return undefined
  const answers = <A>(outcome: QuestionOutcome, format: (values: string[]) => A) => {
    if (outcome.outcome === "cancelled" || outcome.answers.length !== batch.length) return undefined
    const entries: Array<[string, A]> = []
    for (const [i, { key, options }] of batch.entries()) {
      const answer = outcome.answers[i]
      if (!answer) return undefined
      const values: string[] = []
      for (const index of answer.selected) {
        const option = options[index]
        if (!option) return undefined
        values.push(option.label)
      }
      if (answer.other !== undefined) values.push(answer.other)
      entries.push([key, format(values)])
    }
    return Object.fromEntries(entries)
  }
  return { questions, answers }
}
