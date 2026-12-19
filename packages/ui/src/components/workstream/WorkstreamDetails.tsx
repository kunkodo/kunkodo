import type { WorkstreamRow } from "@kunkodo/client"
import {
  type KnownWorkstreamStage,
  type Link,
  maxLinkLabelLength,
  maxLinkTargetLength,
  maxListLength,
  maxTextLength,
  maxWorkstreamTitleLength,
  type Workstream
} from "@kunkodo/protocol"
import { Plus, X } from "lucide-react"
import { type FormEvent, useId, useLayoutEffect, useRef, useState } from "react"
import { type ActionOutcome, useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import {
  detectedKind,
  emptyLinkDraft,
  isKnownLinkKind,
  type LinkDraft,
  linkDraft,
  linkKindLabel,
  linkKindOptions,
  linksFromDrafts
} from "../../lib/links.ts"
import { stageLabel } from "../../lib/workstreams.ts"
import { Markdown } from "../session/Markdown.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Label } from "../ui/label.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"
import { LinkList } from "./LinkList.tsx"

/** What the details editor sets; what it leaves out stays as it is. */
interface DetailsEdit {
  readonly title?: string
  readonly brief?: string
  readonly links?: ReadonlyArray<Link>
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

// The select's values: one to detect the kind, and one per kind, prefixed, so
// that no kind, even one a later version names `detect`, is taken for it.
const detectValue = "detect"
const kindValue = (kind: string) => `kind:${kind}`

/**
 * A link's kind: detected from its address by default, as the protocol
 * recognises one (a GitHub or Gitea pull request, issue or commit, another
 * web address, or a path), or one the engineer chooses. A kind from a later
 * version stays offered while the link has it.
 */
function KindSelect({
  index,
  draft,
  onChange
}: {
  readonly index: number
  readonly draft: LinkDraft
  readonly onChange: (kind: string | undefined) => void
}) {
  const detected =
    draft.target.trim() === "" ? "Detect" : `Detect: ${linkKindLabel(detectedKind(draft.target))}`
  const kinds = [
    ...linkKindOptions,
    ...(draft.kind === undefined || isKnownLinkKind(draft.kind)
      ? []
      : [{ value: draft.kind, label: draft.kind }])
  ]
  const items = [
    { value: detectValue, label: detected, kind: undefined },
    ...kinds.map((option) => ({
      value: kindValue(option.value),
      label: option.label,
      kind: option.value
    }))
  ]
  return (
    <Select
      items={items}
      value={draft.kind === undefined ? detectValue : kindValue(draft.kind)}
      onValueChange={(value) => {
        const item = items.find((candidate) => candidate.value === value)
        if (item !== undefined) onChange(item.kind)
      }}
    >
      <SelectTrigger aria-label={`Link ${index + 1}: kind`} size="sm" className="w-40 shrink-0">
        <SelectValue>
          {(value: string) => items.find((item) => item.value === value)?.label ?? value}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function Editor({
  workstream,
  onSave,
  onCancel,
  blocked
}: {
  readonly workstream: Workstream
  readonly onSave: (fields: Omit<DetailsEdit, "idempotencyKey">) => void
  readonly onCancel: () => void
  /** Why Save waits; what is typed stays. */
  readonly blocked: string | undefined
}) {
  const id = useId()
  // Only the fields the engineer edited are sent, whatever their values: a
  // change the Coordinator made meanwhile to any other field stays.
  const [touched, setTouched] = useState<ReadonlySet<Field>>(new Set())
  const touch = (field: Field) =>
    setTouched((before) => (before.has(field) ? before : new Set([...before, field])))
  const [title, setTitleDraft] = useState(workstream.title)
  const [brief, setBriefDraft] = useState(workstream.brief)
  const [links, setLinksDraft] = useState<ReadonlyArray<LinkDraft>>(workstream.links.map(linkDraft))
  const setTitle = (next: string) => {
    touch("title")
    setTitleDraft(next)
  }
  const setBrief = (next: string) => {
    touch("brief")
    setBriefDraft(next)
  }
  const setLinks = (next: (before: ReadonlyArray<LinkDraft>) => ReadonlyArray<LinkDraft>) => {
    touch("links")
    setLinksDraft(next)
  }
  const titleField = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => titleField.current?.focus(), [])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (title.trim() === "" || blocked !== undefined) return
    const nextLinks = linksFromDrafts(links)
    onSave({
      ...(touched.has("title") ? { title: title.trim() } : {}),
      ...(touched.has("brief") ? { brief } : {}),
      ...(touched.has("links") ? { links: nextLinks } : {})
    })
  }
  const setLink = (index: number, next: Partial<LinkDraft>) =>
    setLinks((before) => before.map((link, at) => (at === index ? { ...link, ...next } : link)))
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
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium">Links</legend>
        {links.map((link, index) => (
          <div key={index} className="flex items-center gap-2">
            <Input
              aria-label={`Link ${index + 1}: address or path`}
              value={link.target}
              maxLength={maxLinkTargetLength}
              placeholder="https://… or a path"
              onChange={(event) => setLink(index, { target: event.target.value })}
            />
            <KindSelect index={index} draft={link} onChange={(kind) => setLink(index, { kind })} />
            <Input
              aria-label={`Link ${index + 1}: label`}
              value={link.label}
              maxLength={maxLinkLabelLength}
              placeholder="Label (optional)"
              className="w-40 shrink-0"
              onChange={(event) => setLink(index, { label: event.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`Remove link ${index + 1}`}
              onClick={() => setLinks((before) => before.filter((_, at) => at !== index))}
            >
              <X />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="self-start"
          disabled={links.length >= maxListLength}
          focusableWhenDisabled
          title={links.length >= maxListLength ? `Maximum ${maxListLength} links` : undefined}
          onClick={() => setLinks((before) => [...before, emptyLinkDraft])}
        >
          <Plus aria-hidden />
          Add link
        </Button>
      </fieldset>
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
  const [editing, setEditing] = useState(false)
  // Read when a save is answered, which can be after Cancel.
  const editorOpen = useRef(false)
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
  const stageUnavailable =
    unavailable ?? (edit.sending ? "Saving the workstream details…" : undefined)
  const shownStage =
    stage.state?.status === "sending" || stage.state?.status === "unconfirmed"
      ? stage.state.input.stage
      : workstream.stage
  const open = () => {
    editorOpen.current = true
    setEditing(true)
  }
  const close = () => {
    editorOpen.current = false
    setEditing(false)
    requestAnimationFrame(() => editButton.current?.focus())
  }
  // The editor, and everything typed in it, stays until the Coordinator
  // answers its save: a refusal or a lost reply leaves it to correct or retry.
  const closeWhenAnswered = (outcome: ActionOutcome) => {
    if (outcome === "answered" && editorOpen.current) close()
  }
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
        <Editor
          workstream={workstream}
          blocked={saveUnavailable}
          onCancel={close}
          onSave={(fields) => {
            if (Object.keys(fields).length === 0) return close()
            void edit
              .run({ ...fields, idempotencyKey: crypto.randomUUID() })
              .then(closeWhenAnswered)
          }}
        />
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
          edit.retry === undefined ? undefined : () => void edit.retry?.().then(closeWhenAnswered)
        }
        unconfirmed="Saved. The Workstream Coordinator's feed has not shown it yet."
      />
    </section>
  )
}
