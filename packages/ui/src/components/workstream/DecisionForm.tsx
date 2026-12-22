import type { DecisionWriteState, EntryRow } from "@kunkodo/client"
import {
  type DecisionState,
  type EntryId,
  maxTextLength,
  sourceTrustRequired,
  type WorkstreamId
} from "@kunkodo/protocol"
import { X } from "lucide-react"
import { type FormEvent, useEffect, useId, useState } from "react"
import type { SetDraft } from "../../AppMemory.tsx"
import { useDraft } from "../../AppMemory.tsx"
import { useDecisionWrites, useTellAgentOffer } from "../../hooks/useDecisions.ts"
import { useLinkRecogniser, waitingForSites } from "../../hooks/useForge.ts"
import { useCoordinator } from "../../hooks/useWorkstreams.ts"
import {
  authorities,
  type DecisionDraft,
  decisionInput,
  emptyDecision,
  sameDraft
} from "../../lib/decisionForm.ts"
import {
  decisionName,
  type FieldProblem,
  fieldProblems,
  isInvalid,
  isPending
} from "../../lib/decisionReview.ts"
import { linksWaitingForSites } from "../../lib/links.ts"
import { authorityLabel } from "../../lib/workstreams.ts"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Label } from "../ui/label.tsx"
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { LinkEditor } from "./LinkEditor.tsx"
import { FieldProblems, TellAgent } from "./ReviewForm.tsx"
import { WriteStatus } from "./WriteStatus.tsx"

const authorityHelp: Record<(typeof authorities)[number], string> = {
  "own-call": "Your own judgement.",
  instructed: "Someone with the authority told you so.",
  "externally-informed": "A source outside the team informed it: say how far it is trusted."
}

const textareaClass =
  "w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none aria-invalid:border-destructive"

/** The decision form's id, for the page to bring it into view when Supersede opens it. */
export const decisionFormId = "decision-form"

/** A field's problems and the attributes that tie them to it. */
const describe = (id: string, problems: ReadonlyArray<FieldProblem>, help?: string) => ({
  "aria-invalid": problems.length > 0 || undefined,
  "aria-describedby":
    [help, problems.length > 0 ? `${id}-problems` : undefined].filter(Boolean).join(" ") ||
    undefined
})

/** Where the page keeps a workstream's decision draft: open while it holds one. */
export const decisionDraftKey = (workstreamId: WorkstreamId) => `decision-form:${workstreamId}`

interface FormContext {
  readonly entries: ReadonlyArray<EntryRow>
  readonly decisions: ReadonlyMap<EntryId, DecisionState>
  readonly unavailable: string | undefined
}

/**
 * The engineer's own decision in a workstream (0016): New decision opens the
 * form, and Supersede in a decision's menu opens it with that decision in
 * what it supersedes. The draft is the page's, kept while the engineer is
 * away. Once the decision is confirmed, the form closes if it still holds
 * what was sent; changes made since stay, and would be another decision. A
 * field that cannot be saved is said in words below it, and nothing is sent.
 * Whether each agent was told of a supersede is said on the decision it
 * superseded, in the log.
 */
export function DecisionSection({
  workstreamId,
  ...context
}: FormContext & { readonly workstreamId: WorkstreamId }) {
  const coordinator = useCoordinator()
  const writes = useDecisionWrites()
  const recognise = useLinkRecogniser()
  const [draft, setDraft] = useDraft<DecisionDraft | undefined>(
    decisionDraftKey(workstreamId),
    undefined
  )
  const [submitted, setSubmitted] = useDraft<
    { readonly key: string; readonly draft: DecisionDraft } | undefined
  >(`decision-submitted:${workstreamId}`, undefined)
  const [problems, setProblems] = useState<ReadonlyArray<FieldProblem>>([])
  // A decision confirmed while the form held changes made since it was sent.
  const [savedEarlier, setSavedEarlier] = useDraft(`decision-saved-earlier:${workstreamId}`, false)
  const byKey = (key: string | undefined) =>
    key === undefined ? undefined : writes.find(({ input }) => input.idempotencyKey === key)
  const write = byKey(submitted?.key)
  const confirmed = write?.status === "confirmed"
  useEffect(() => {
    if (!confirmed || submitted === undefined) return
    setSubmitted(undefined)
    const now = draft
    if (now === undefined) return
    if (sameDraft(now, submitted.draft)) setDraft(undefined)
    else setSavedEarlier(true)
  }, [confirmed, submitted, draft, setDraft, setSubmitted, setSavedEarlier])
  const blocked =
    context.unavailable ??
    (isPending(write) ? "The decision sent is waiting for its answer." : undefined)
  const save = (now: DecisionDraft, offered: boolean) => {
    if (blocked !== undefined) return
    const key = crypto.randomUUID()
    const { input, fields } = decisionInput(now, recognise)
    setProblems([])
    setSavedEarlier(false)
    setSubmitted({ key, draft: now })
    coordinator
      .writeDecision({
        ...input,
        tellAgent: offered && input.tellAgent === true,
        workstreamId,
        idempotencyKey: key
      })
      .catch((cause: unknown) => {
        if (!isInvalid(cause)) return
        // Never sent: the client's record of it goes, and the form says why.
        setProblems(fieldProblems(cause, fields))
        coordinator.dismissDecisionWrite(key)
        setSubmitted(undefined)
      })
  }
  if (draft === undefined)
    return (
      <div className="flex flex-col items-start gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={context.unavailable !== undefined}
          focusableWhenDisabled
          title={context.unavailable}
          onClick={() => {
            setProblems([])
            setSavedEarlier(false)
            setDraft(emptyDecision)
          }}
        >
          New decision
        </Button>
        <WriteStatus write={write} unavailable={context.unavailable} />
      </div>
    )
  return (
    <DecisionForm
      {...context}
      draft={draft}
      setDraft={setDraft}
      write={write}
      problems={problems}
      savedEarlier={savedEarlier}
      blocked={blocked}
      onSave={save}
      onCancel={() => {
        setProblems([])
        setDraft(undefined)
      }}
    />
  )
}

function DecisionForm({
  draft,
  setDraft,
  entries,
  decisions,
  unavailable,
  write,
  problems,
  savedEarlier,
  blocked,
  onSave,
  onCancel
}: FormContext & {
  readonly draft: DecisionDraft
  readonly setDraft: SetDraft<DecisionDraft | undefined>
  readonly write: DecisionWriteState | undefined
  readonly problems: ReadonlyArray<FieldProblem>
  readonly savedEarlier: boolean
  readonly blocked: string | undefined
  readonly onSave: (draft: DecisionDraft, offered: boolean) => void
  readonly onCancel: () => void
}) {
  const id = useId()
  const set = <K extends keyof DecisionDraft>(field: K, value: DecisionDraft[K]) =>
    setDraft((before) => (before === undefined ? before : { ...before, [field]: value }))
  const byId = new Map(entries.map((entry) => [entry.id as EntryId, entry]))
  const supersedable = entries.filter(
    (entry) =>
      entry.body.type === "decision" &&
      decisions.get(entry.id)?.status !== "superseded" &&
      !draft.supersedes.includes(entry.id)
  )
  const superseded = draft.supersedes.flatMap((target) => {
    const entry = byId.get(target)
    return entry === undefined ? [] : [entry]
  })
  const { offer, waiting } = useTellAgentOffer(superseded)
  const recognise = useLinkRecogniser()
  // Said on the page, not only on Save: it passes once the sites are read.
  const sitesWait = waitingForSites(linksWaitingForSites(draft.links, recognise))
  const saveBlocked = blocked ?? waiting ?? sitesWait
  const of = (field: string) => problems.filter((problem) => problem.field === field)
  const linkProblems = new Map(
    of("links").flatMap((problem) =>
      problem.index === undefined ? [] : [[problem.index, problem.message] as const]
    )
  )
  const save = (event: FormEvent) => {
    event.preventDefault()
    if (saveBlocked === undefined && offer !== undefined) onSave(draft, offer.offered)
  }
  const choiceProblems = of("choice")
  const optionsProblems = of("optionsRejected")
  const rationaleProblems = of("rationale")
  const trustProblems = of("sourceTrust")
  const supersedeProblems = of("supersedes")
  const otherProblems = problems.filter(
    (problem) =>
      !["choice", "optionsRejected", "rationale", "sourceTrust", "supersedes"].includes(
        problem.field
      ) && !(problem.field === "links" && problem.index !== undefined)
  )
  const sending = write?.status === "sending"
  return (
    <form
      id={decisionFormId}
      tabIndex={-1}
      onSubmit={save}
      aria-label="Write a decision"
      className="flex flex-col gap-4 rounded-lg border p-3 outline-none"
    >
      <h3 className="text-sm font-semibold">
        {draft.supersedes.length > 0 ? "A decision that supersedes" : "Your decision"}
      </h3>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-choice`}>Choice</Label>
        <textarea
          id={`${id}-choice`}
          maxLength={maxTextLength}
          rows={2}
          value={draft.choice}
          // Opened by the engineer: the keyboard goes to the choice.
          autoFocus
          onChange={(event) => set("choice", event.target.value)}
          className={textareaClass}
          {...describe(`${id}-choice`, choiceProblems, `${id}-choice-help`)}
        />
        <p id={`${id}-choice-help`} className="text-xs text-muted-foreground">
          Markdown. What was decided.
        </p>
        <FieldProblems id={`${id}-choice-problems`} problems={choiceProblems} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-options`}>Options rejected (optional)</Label>
        <textarea
          id={`${id}-options`}
          maxLength={maxTextLength}
          rows={2}
          value={draft.optionsRejected}
          onChange={(event) => set("optionsRejected", event.target.value)}
          className={textareaClass}
          {...describe(`${id}-options`, optionsProblems)}
        />
        <FieldProblems id={`${id}-options-problems`} problems={optionsProblems} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-rationale`}>Rationale</Label>
        <textarea
          id={`${id}-rationale`}
          maxLength={maxTextLength}
          rows={3}
          value={draft.rationale}
          onChange={(event) => set("rationale", event.target.value)}
          className={textareaClass}
          {...describe(`${id}-rationale`, rationaleProblems)}
        />
        <FieldProblems id={`${id}-rationale-problems`} problems={rationaleProblems} />
      </div>
      <div className="flex flex-col gap-1.5">
        <span id={`${id}-authority`} className="text-sm font-medium">
          Authority
        </span>
        <RadioGroup
          aria-labelledby={`${id}-authority`}
          value={draft.authority}
          onValueChange={(value) => set("authority", value as DecisionDraft["authority"])}
        >
          {authorities.map((authority) => (
            <Label key={authority} className="items-start font-normal">
              <RadioGroupItem value={authority} />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">{authorityLabel(authority)}</span>
                <span className="text-xs text-muted-foreground">{authorityHelp[authority]}</span>
              </span>
            </Label>
          ))}
        </RadioGroup>
      </div>
      {draft.authority === "externally-informed" ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-trust`}>Source trust</Label>
          <Input
            id={`${id}-trust`}
            value={draft.sourceTrust}
            maxLength={200}
            autoComplete="off"
            aria-required="true"
            onChange={(event) => set("sourceTrust", event.target.value)}
            {...describe(
              `${id}-trust`,
              trustProblems,
              trustProblems.length === 0 ? `${id}-trust-help` : undefined
            )}
          />
          {trustProblems.length === 0 ? (
            <p id={`${id}-trust-help`} className="text-xs text-muted-foreground">
              {sourceTrustRequired}
            </p>
          ) : null}
          <FieldProblems id={`${id}-trust-problems`} problems={trustProblems} />
        </div>
      ) : null}
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium">Supersedes</legend>
        {superseded.length === 0 && draft.supersedes.length === 0 ? (
          <p className="text-xs text-muted-foreground">No earlier decision.</p>
        ) : (
          <ul aria-label="Decisions it supersedes" className="flex flex-col gap-1">
            {draft.supersedes.map((target) => (
              <li key={target} className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{decisionName(byId.get(target))}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Do not supersede ${decisionName(byId.get(target))}`}
                  onClick={() =>
                    set(
                      "supersedes",
                      draft.supersedes.filter((other) => other !== target)
                    )
                  }
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {supersedable.length === 0 ? null : (
          <Select
            value={null}
            onValueChange={(value) => {
              if (value !== null) set("supersedes", [...draft.supersedes, value as EntryId])
            }}
            items={supersedable.map((entry) => ({
              value: entry.id,
              label: decisionName(entry)
            }))}
          >
            <SelectTrigger size="sm" aria-label="Supersede a decision" className="w-full max-w-md">
              <SelectValue placeholder="Supersede a decision…" />
            </SelectTrigger>
            <SelectContent aria-label="Decisions" alignItemWithTrigger={false}>
              {supersedable.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {decisionName(entry)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <FieldProblems id={`${id}-supersedes-problems`} problems={supersedeProblems} />
        {draft.supersedes.length === 0 ? null : (
          <TellAgent
            offer={offer}
            checked={draft.tellAgent}
            onChange={(checked) => set("tellAgent", checked)}
            help={(sessions) =>
              `Once the decision is saved, ${
                sessions === 1
                  ? "the session that follows"
                  : `each of the ${sessions} sessions that follow`
              } the decisions it supersedes is told of it, including a session you set to follow them.`
            }
          />
        )}
      </fieldset>
      <LinkEditor
        links={draft.links}
        onChange={(update) =>
          setDraft((before) =>
            before === undefined ? before : { ...before, links: update(before.links) }
          )
        }
        problems={linkProblems}
        recognise={recognise}
      />
      <FieldProblems id={`${id}-problems`} problems={otherProblems} />
      <WriteStatus write={write} unavailable={unavailable} />
      {savedEarlier ? (
        <p role="status" className="text-xs text-muted-foreground">
          The decision you sent was written. What you changed since is still here: saving it writes
          another decision.
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={saveBlocked !== undefined}
          focusableWhenDisabled
          title={saveBlocked}
        >
          {sending ? "Writing…" : "Write decision"}
        </Button>
        {sitesWait === undefined ? null : (
          <p role="status" className="self-center text-xs text-muted-foreground">
            {sitesWait}
          </p>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
