import { cn } from "cn"
import type { PendingAction, PermissionEntry, QuestionEntry } from "@kunkodo/client"
import type {
  AgentMode,
  PermissionOutcome,
  Question,
  QuestionAnswer,
  QuestionOutcome
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { useId } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { questionDraftKey } from "../../lib/memory.ts"
import {
  answerEntry,
  permissionLabel,
  questionAnswer,
  type AnswerFeedback
} from "../../lib/transcript.ts"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Markdown } from "./Markdown.tsx"
import { OtherArguments, RawText, showsPatch, ToolContents, ToolInput } from "./ToolCard.tsx"

interface RequestProps {
  readonly pending: readonly PendingAction[]
  readonly feedback?: AnswerFeedback | undefined
  /** Nothing can be answered: the session is closed. */
  readonly disabled?: boolean | undefined
  /** Nothing can be sent now, as without a connection; answers can still be begun. */
  readonly blocked?: boolean | undefined
  /** Another machine's request: where it waits, in place of the ways to answer it. */
  readonly waitingAt?: string | undefined
}

function WaitingAt({ place }: { readonly place: string }) {
  return (
    <p className="text-xs font-medium text-muted-foreground">
      Not answered yet. It can be answered on {place}.
    </p>
  )
}

function RequestStatus({
  status,
  feedback
}: {
  readonly status?: string | undefined
  readonly feedback?: AnswerFeedback | undefined
}) {
  if (status)
    return (
      <p role="status" className="text-xs font-medium text-muted-foreground">
        {status}
      </p>
    )
  if (feedback?.status === "failed") {
    return (
      <p role="alert" className="text-sm text-destructive">
        Could not send the answer. {feedback.message}
      </p>
    )
  }
  return null
}

const isJsonObject = Schema.is(Schema.JsonObject)

const cardClass = "space-y-3 rounded-md border border-amber-600/45 bg-card px-3 py-3 text-sm"

export function PermissionCard({
  entry,
  pending,
  feedback,
  disabled,
  blocked,
  waitingAt,
  modes,
  onAnswer
}: RequestProps & {
  readonly entry: PermissionEntry
  readonly modes?: readonly AgentMode[] | undefined
  readonly onAnswer: (outcome: PermissionOutcome) => void
}) {
  const id = useId()
  const { request } = entry
  const { entry: shown, status } = answerEntry(entry, pending, feedback)
  const outcome = shown.resolution?.outcome
  const selected =
    outcome?.outcome === "selected"
      ? request.options.find(({ optionId }) => optionId === outcome.optionId)
      : undefined
  const tool = request.subject.type === "tool_call" ? request.subject.toolCall : undefined
  const isPlan = tool?.name === "ExitPlanMode"
  const plan = isPlan
    ? tool?.content
        ?.flatMap((part) =>
          part.type === "content" && part.content.type === "text" ? [part.content.text] : []
        )
        .join("\n\n")
    : undefined
  return (
    <section tabIndex={-1} aria-labelledby={id} className={cardClass}>
      <h2 id={id} className="font-medium whitespace-pre-wrap wrap-anywhere">
        {request.title}
      </h2>
      {request.description && (
        <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
          {request.description}
        </p>
      )}
      {isPlan
        ? !entry.resolution && (
            <>
              {plan && <Markdown text={plan} />}
              {/* The plan argument is the text shown above. */}
              <OtherArguments
                value={tool?.rawInput}
                shows={
                  plan && isJsonObject(tool?.rawInput) && tool.rawInput.plan === plan
                    ? ["plan"]
                    : []
                }
              />
              <ToolContents
                content={
                  tool?.content?.filter(
                    (part) => part.type !== "content" || part.content.type !== "text"
                  ) ?? []
                }
                complete
              />
            </>
          )
        : tool && (
            <>
              <ToolInput
                value={tool.rawInput}
                name={tool.name}
                hasDiff={tool.content?.some(showsPatch)}
              />
              <ToolContents content={tool.content ?? []} complete />
            </>
          )}
      {outcome === undefined && waitingAt !== undefined && <WaitingAt place={waitingAt} />}
      {outcome === undefined && waitingAt === undefined && (
        <div className="flex flex-wrap gap-2">
          {request.options.map((option) => {
            const mode = isPlan
              ? modes?.find((offered) => offered.id === option.optionId)
              : undefined
            const loosens = mode?.loosens ?? (isPlan && option.kind === "allow_always")
            return (
              <Button
                key={option.optionId}
                type="button"
                size="sm"
                variant="outline"
                // Wrapped inside the button however long the rule it grants:
                // its scope, at the end, stays in sight.
                className={cn(
                  "h-auto min-h-7 max-w-full shrink flex-wrap justify-start py-1 text-left whitespace-normal",
                  loosens &&
                    "border-amber-600 bg-amber-50 text-amber-950 hover:bg-amber-100 dark:border-amber-600 dark:bg-amber-950 dark:text-amber-100 dark:hover:bg-amber-900"
                )}
                disabled={disabled || blocked}
                onClick={(event) => {
                  event.currentTarget.closest("section")?.focus({ preventScroll: true })
                  onAnswer({ outcome: "selected", optionId: option.optionId })
                }}
              >
                <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                  {permissionLabel(option, isPlan)}
                </span>
                {loosens && <span className="text-xs font-semibold">(loosens permissions)</span>}
              </Button>
            )
          })}
        </div>
      )}
      {outcome?.outcome === "selected" && (
        <p className="whitespace-pre-wrap wrap-anywhere">
          {selected ? permissionLabel(selected, isPlan) : outcome.optionId}
        </p>
      )}
      <RequestStatus status={status} feedback={feedback} />
    </section>
  )
}

interface Draft {
  readonly selected: readonly number[]
  readonly text: string
}
const empty: Draft = { selected: [], text: "" }
const noDrafts: Readonly<Record<number, Draft>> = {}

function QuestionFields({
  question,
  draft,
  disabled,
  onChange
}: {
  readonly question: Question
  readonly draft: Draft
  readonly disabled?: boolean | undefined
  readonly onChange: (draft: Draft) => void
}) {
  const id = useId()
  return (
    <fieldset disabled={disabled} className="space-y-2 border-t pt-2">
      <legend className="font-medium">{question.question}</legend>
      {question.options.map((option, index) => {
        const checked = draft.selected.includes(index)
        return (
          <div key={index} className="space-y-1">
            <label className="flex w-fit items-start gap-2">
              <input
                type={question.multiSelect ? "checkbox" : "radio"}
                name={id}
                checked={checked}
                className="mt-1 accent-primary"
                onChange={() =>
                  onChange({
                    selected: question.multiSelect
                      ? checked
                        ? draft.selected.filter((value) => value !== index)
                        : [...draft.selected, index]
                      : [index],
                    text: question.multiSelect ? draft.text : ""
                  })
                }
              />
              <span>
                {option.label}
                {option.description && (
                  <span className="block text-xs text-muted-foreground">{option.description}</span>
                )}
              </span>
            </label>
            {option.preview && (
              <details className="ml-5 text-xs text-muted-foreground">
                <summary className="cursor-pointer">Preview of {option.label}</summary>
                <RawText>{option.preview}</RawText>
              </details>
            )}
          </div>
        )
      })}
      {question.allowOther && (
        <label className="block space-y-1">
          <span>{question.options.length === 0 ? "Your answer" : "Other answer"}</span>
          <Input
            value={draft.text}
            onChange={(event) =>
              onChange({
                text: event.currentTarget.value,
                selected:
                  question.multiSelect || !event.currentTarget.value.trim() ? draft.selected : []
              })
            }
          />
        </label>
      )}
    </fieldset>
  )
}

function AnsweredQuestions({
  questions,
  answers
}: {
  readonly questions: readonly Question[]
  readonly answers: readonly QuestionAnswer[]
}) {
  return (
    <dl className="space-y-2">
      {questions.map((question, i) => {
        const answer = answers[i]
        return (
          <div key={i}>
            <dt>{question.question}</dt>
            <dd className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
              {[
                ...(answer?.selected.map(
                  (index) => question.options[index]?.label ?? `Option ${index + 1}`
                ) ?? []),
                answer?.other
              ]
                .filter((value) => value !== undefined)
                .join(", ")}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

export function QuestionCard({
  entry,
  pending,
  feedback,
  disabled,
  blocked,
  waitingAt,
  onAnswer
}: RequestProps & {
  readonly entry: QuestionEntry
  readonly onAnswer: (outcome: QuestionOutcome) => void
}) {
  const id = useId()
  const { questions } = entry.request
  // Kept above the page, so that leaving the session and coming back finds
  // the answers begun; the shell forgets them once the session has no question
  // waiting (`cleanMemory`).
  const [drafts, setDrafts] = useDraft<Readonly<Record<number, Draft>>>(
    questionDraftKey(entry.request.sessionId, entry.request.id),
    noDrafts
  )
  const { entry: shown, status } = answerEntry(entry, pending, feedback)
  const outcome = shown.resolution?.outcome
  const [first, ...rest] = questions.map((question, i) => {
    const draft = drafts[i] ?? empty
    return questionAnswer(question, draft.selected, draft.text)
  })
  const valid = first !== undefined && rest.every((answer) => answer !== undefined)
  return (
    <section tabIndex={-1} aria-labelledby={id} className={cardClass}>
      <h2 id={id} className="font-medium">
        {questions.length === 1 ? questions[0].header || "Question" : "Questions from the agent"}
      </h2>
      {outcome === undefined && waitingAt !== undefined && (
        <>
          <ul className="space-y-1">
            {questions.map(({ question, options }, i) => (
              <li key={i}>
                {question}
                {options.length === 0 ? null : (
                  <span className="block text-xs text-muted-foreground">
                    {options.map(({ label }) => label).join(" · ")}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <WaitingAt place={waitingAt} />
        </>
      )}
      {outcome === undefined && waitingAt === undefined && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (valid && !disabled && !blocked) {
              event.currentTarget.closest("section")?.focus({ preventScroll: true })
              onAnswer({ outcome: "answered", answers: [first, ...rest] })
            }
          }}
        >
          {questions.map((question, i) => (
            <QuestionFields
              key={i}
              question={question}
              draft={drafts[i] ?? empty}
              disabled={disabled}
              onChange={(draft) => setDrafts((before) => ({ ...before, [i]: draft }))}
            />
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={!valid || disabled || blocked}>
              {questions.length === 1 ? "Send answer" : "Send answers"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || blocked}
              onClick={(event) => {
                event.currentTarget.closest("section")?.focus({ preventScroll: true })
                onAnswer({ outcome: "cancelled" })
              }}
            >
              Dismiss
            </Button>
          </div>
        </form>
      )}
      {outcome?.outcome === "answered" && (
        <AnsweredQuestions questions={questions} answers={outcome.answers} />
      )}
      {outcome?.outcome === "cancelled" && (
        <ul>
          {questions.map(({ question }, i) => (
            <li key={i}>{question}</li>
          ))}
        </ul>
      )}
      <RequestStatus status={status} feedback={feedback} />
    </section>
  )
}
