import type { WorkstreamRow } from "@kunkodo/client"
import {
  type KnownWorkstreamStage,
  type Link,
  maxTextLength,
  maxWorkstreamTitleLength,
  type Workstream
} from "@kunkodo/protocol"
import { type FormEvent, useId, useLayoutEffect, useRef, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { type ActionOutcome, useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import {
  type LinkDraft,
  linkDraft,
  type LinkRecogniser,
  linksFromDrafts,
  linksWaitingForSites
} from "../../lib/links.ts"
import { useLinkRecogniser, waitingForSites } from "../../hooks/useForge.ts"
import { stageLabel } from "../../lib/workstreams.ts"
import { Markdown } from "../session/Markdown.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Label } from "../ui/label.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"
import { LinkEditor } from "./LinkEditor.tsx"
import { LinkList } from "./LinkList.tsx"

/** What the details editor sets; what it leaves out stays as it is. */
interface EditFields {
  readonly title?: string
  readonly brief?: string
  readonly links?: ReadonlyArray<Link>
}

interface DetailsEdit extends EditFields {
  readonly idempotencyKey: string
}

interface StageEdit {
  readonly stage: KnownWorkstreamStage
  readonly idempotencyKey: string
}

const stageOptions = (["backlog", "active", "done"] as const).map((value) => ({
  value,
  label: stageLabel(value)
}))

type Field = "title" | "brief" | "links"

/** What is typed in the editor, and which fields the engineer edited and has not saved. */
interface Draft {
  readonly touched: ReadonlySet<Field>
  readonly title: string
  readonly brief: string
  readonly links: ReadonlyArray<LinkDraft>
}

const draftOf = (workstream: Workstream, recognise: LinkRecogniser): Draft => ({
  touched: new Set(),
  title: workstream.title,
  brief: workstream.brief,
  links: workstream.links.map((link) => linkDraft(link, recognise))
})

/**
 * What a save of the draft sends: only the fields the engineer edited,
 * whatever their values, so that a change the Coordinator made meanwhile to
 * any other field stays. A field saved and not changed since is no longer
 * edited (`afterSaved`).
 */
const fieldsOf = (
  { touched, title, brief, links }: Draft,
  recognise: LinkRecogniser
): EditFields => ({
  ...(touched.has("title") ? { title: title.trim() } : {}),
  ...(touched.has("brief") ? { brief } : {}),
  ...(touched.has("links") ? { links: linksFromDrafts(links, recognise) } : {})
})

const fields: ReadonlyArray<Field> = ["title", "brief", "links"]

const sameLinkDrafts = (a: ReadonlyArray<LinkDraft>, b: ReadonlyArray<LinkDraft>) =>
  a.length === b.length &&
  a.every(
    (link, at) =>
      link.target === b[at]!.target &&
      link.label === b[at]!.label &&
      link.kind === b[at]!.kind &&
      // Choosing Detect leaves the kind unset but changes what is saved.
      (link.kindChosen === true) === (b[at]!.kindChosen === true)
  )

/**
 * Whether a field holds what it held in another draft, as typed: a link row
 * with no address yet counts, though a save drops it.
 */
const sameField = (field: Field, a: Draft, b: Draft) =>
  field === "links" ? sameLinkDrafts(a.links, b.links) : a[field] === b[field]

/** Whether the editor holds exactly what it held when a save was submitted. */
const unchangedSince = (now: Draft, submitted: Draft) =>
  fields.every((field) => sameField(field, now, submitted))

/**
 * The draft once a save of `submitted` is answered: a field that still holds
 * what was submitted is no longer the engineer's change, so that the next
 * Save leaves a change made elsewhere since; one changed since stays.
 */
const afterSaved = (now: Draft, submitted: Draft): Draft => ({
  ...now,
  touched: new Set([...now.touched].filter((field) => !sameField(field, now, submitted)))
})

function Editor({
  draft,
  onChange,
  onSave,
  onCancel,
  blocked,
  sitesWait,
  recognise
}: {
  readonly draft: Draft
  readonly onChange: (update: (before: Draft) => Draft) => void
  readonly onSave: (submitted: Draft) => void
  readonly onCancel: () => void
  /** Why Save waits; what is typed stays, and can still be changed. */
  readonly blocked: string | undefined
  /** Why Save waits for the Jira sites, which the page says. */
  readonly sitesWait: string | undefined
  readonly recognise: LinkRecogniser
}) {
  const id = useId()
  const { title, brief, links } = draft
  const set = <K extends Field>(field: K, next: (before: Draft[K]) => Draft[K]) =>
    onChange((before) => ({
      ...before,
      [field]: next(before[field]),
      touched: before.touched.has(field) ? before.touched : new Set([...before.touched, field])
    }))
  const setTitle = (next: string) => set("title", () => next)
  const setBrief = (next: string) => set("brief", () => next)
  const setLinks = (next: (before: ReadonlyArray<LinkDraft>) => ReadonlyArray<LinkDraft>) =>
    set("links", next)
  const titleField = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => titleField.current?.focus(), [])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (title.trim() === "" || blocked !== undefined) return
    onSave(draft)
  }
  return (
    <form onSubmit={submit} aria-label="Edit workstream" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-title`}>Title</Label>
        <Input
          ref={titleField}
          id={`${id}-title`}
          value={title}
          maxLength={maxWorkstreamTitleLength}
          required
          autoComplete="off"
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-brief`}>Brief</Label>
        <textarea
          maxLength={maxTextLength}
          id={`${id}-brief`}
          value={brief}
          rows={6}
          onChange={(event) => setBrief(event.target.value)}
          className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        />
      </div>
      <LinkEditor links={links} onChange={setLinks} recognise={recognise} />
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={title.trim() === "" || blocked !== undefined}
          focusableWhenDisabled
          title={blocked}
        >
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {sitesWait === undefined ? null : (
          <p role="status" className="self-center text-xs text-muted-foreground">
            {sitesWait}
          </p>
        )}
      </div>
    </form>
  )
}

/**
 * A workstream's stage and details. The stage saves on selection; the editor
 * saves the fields it touched. Each keeps its own outcome and retry key.
 */
export function WorkstreamDetails({
  workstream,
  onEdit,
  unavailable
}: {
  /** With any edit pending shown over it (`withPendingWorkstream`). */
  readonly workstream: WorkstreamRow
  readonly onEdit: (
    input: DetailsEdit | StageEdit
  ) => Promise<{ readonly cursor: number; readonly confirmation: string }>
  /** Why nothing can be changed now, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}) {
  // What is typed in the editor while it is open.
  const [draft, setDraft] = useState<Draft>()
  const editing = draft !== undefined
  // Read when a save is answered, which can be after Cancel or more typing.
  const editorOpen = useRef(false)
  const typed = useRef(draft)
  useLayoutEffect(() => {
    typed.current = draft
  })
  // A save was answered while the editor held newer changes, which stay.
  const [savedEarlier, setSavedEarlier] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const stageId = useId()
  // The row has reached the write's place in the log, or gone past it.
  const shows = (answer: { readonly cursor: number }) => workstream.cursor >= answer.cursor
  const edit = useWorkstreamAction(`edit:${workstream.id}`, (input: DetailsEdit) => onEdit(input), {
    shows
  })
  const stage = useWorkstreamAction(`stage:${workstream.id}`, (input: StageEdit) => onEdit(input), {
    shows
  })
  // The client's optimistic projection has one edit slot per workstream.
  // A stage choice can supersede another stage choice in that slot.
  const editUnavailable = unavailable ?? (stage.sending ? "Saving the stage…" : undefined)
  // The editor's Save also waits for its own save to be answered.
  const saveUnavailable =
    editUnavailable ?? (edit.sending ? "Saving the workstream details…" : undefined)
  const recognise = useLinkRecogniser()
  const sitesWait =
    draft === undefined || !draft.touched.has("links")
      ? undefined
      : waitingForSites(linksWaitingForSites(draft.links, recognise))
  const stageUnavailable =
    unavailable ?? (edit.sending ? "Saving the workstream details…" : undefined)
  const shownStage =
    stage.state?.status === "sending" || stage.state?.status === "unconfirmed"
      ? stage.state.input.stage
      : workstream.stage
  const open = () => {
    editorOpen.current = true
    setSavedEarlier(false)
    setDraft(draftOf(workstream, recognise))
  }
  const close = () => {
    editorOpen.current = false
    setSavedEarlier(false)
    setDraft(undefined)
    requestAnimationFrame(() => editButton.current?.focus())
  }
  // What the editor held when the latest save was submitted, as typed, so
  // that Retry, which sends that save again, compares with it too. Kept in
  // the page's memory beside the action, which outlives the page: Retry
  // offered after leaving and coming back still knows what it sends.
  const [submitted, setSubmitted] = useDraft<
    { readonly idempotencyKey: string; readonly draft: Draft } | undefined
  >(`edit-submitted:${workstream.id}`, undefined)
  // The editor, and everything typed in it, stays until the Coordinator
  // answers its save: a refusal or a lost reply leaves it to correct or retry.
  // Answered, it closes only if it still holds what was submitted: changes
  // made since, while the save was sent or before Retry, stay for another
  // Save, which sends only them.
  const closeWhenAnswered = (then: Draft | undefined) => (outcome: ActionOutcome) => {
    if (outcome !== "answered" || !editorOpen.current || then === undefined) return
    const now = typed.current
    if (now === undefined || unchangedSince(now, then)) return close()
    setDraft((before) => (before === undefined ? before : afterSaved(before, then)))
    setSavedEarlier(true)
  }
  // Retry sends what was first submitted, under its key (decision 0022).
  const lostInput =
    edit.state?.status === "failed" && edit.state.failure.kind === "lost"
      ? edit.state.input
      : undefined
  const lostDraft =
    lostInput !== undefined && submitted?.idempotencyKey === lostInput.idempotencyKey
      ? submitted.draft
      : undefined
  const changedSinceLost =
    lostDraft !== undefined && draft !== undefined && !unchangedSince(draft, lostDraft)
  return (
    <section aria-label="About the workstream" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={stageId} className="text-xs text-muted-foreground">
          Stage
        </Label>
        <Select
          value={shownStage}
          onValueChange={(value) => {
            const next = stageOptions.find((option) => option.value === value)
            if (next === undefined || stageUnavailable !== undefined) return
            void stage.run({ stage: next.value, idempotencyKey: crypto.randomUUID() })
          }}
          items={stageOptions}
          disabled={stageUnavailable !== undefined}
        >
          <SelectTrigger id={stageId} size="sm" title={stageUnavailable}>
            <SelectValue>{(value: string) => stageLabel(value)}</SelectValue>
          </SelectTrigger>
          <SelectContent aria-label="Stage" alignItemWithTrigger={false}>
            {stageOptions.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {stage.sending ? (
          <span role="status" className="text-xs text-muted-foreground">
            Saving stage…
          </span>
        ) : null}
        {edit.sending ? (
          <span role="status" className="text-xs text-muted-foreground">
            Saving…
          </span>
        ) : null}
        {editing ? null : (
          <Button
            ref={editButton}
            type="button"
            variant="outline"
            size="xs"
            className="ml-auto"
            disabled={edit.sending || unavailable !== undefined}
            focusableWhenDisabled
            title={unavailable}
            onClick={open}
          >
            Edit
          </Button>
        )}
      </div>
      <ActionFeedback
        state={stage.state}
        unavailable={stageUnavailable}
        onRetry={stage.retry === undefined ? undefined : () => void stage.retry?.()}
        unconfirmed="Stage saved. The Workstream Coordinator's feed has not shown it yet."
      />
      {editing ? (
        <>
          <Editor
            draft={draft}
            onChange={(update) =>
              setDraft((before) => (before === undefined ? before : update(before)))
            }
            blocked={saveUnavailable ?? sitesWait}
            sitesWait={sitesWait}
            recognise={recognise}
            onCancel={close}
            onSave={(now) => {
              const edited = fieldsOf(now, recognise)
              if (Object.keys(edited).length === 0) return close()
              setSavedEarlier(false)
              const idempotencyKey = crypto.randomUUID()
              setSubmitted({ idempotencyKey, draft: now })
              void edit.run({ ...edited, idempotencyKey }).then(closeWhenAnswered(now))
            }}
          />
          {savedEarlier ? (
            <p role="status" className="text-xs text-muted-foreground">
              The earlier version was saved. The changes made since are not saved yet.
            </p>
          ) : null}
        </>
      ) : (
        <>
          {workstream.brief.trim() === "" ? (
            <p className="text-sm text-muted-foreground">No brief.</p>
          ) : (
            <Markdown text={workstream.brief} />
          )}
          <LinkList links={workstream.links} label="Links" />
        </>
      )}
      <ActionFeedback
        state={edit.state}
        unavailable={editUnavailable}
        onRetry={
          edit.retry === undefined || lostInput === undefined
            ? undefined
            : () => {
                setSavedEarlier(false)
                void edit.retry?.().then(closeWhenAnswered(lostDraft))
              }
        }
        retryNote={
          changedSinceLost
            ? "Retry sends the version you saved; the changes made since wait for Save."
            : undefined
        }
        unconfirmed="Saved. The Workstream Coordinator's feed has not shown it yet."
      />
    </section>
  )
}
