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
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { stageLabel } from "../../lib/workstreams.ts"
import { Markdown } from "../session/Markdown.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Label } from "../ui/label.tsx"
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"
import { LinkList } from "./LinkList.tsx"

/** What an edit sets; what it leaves out stays as it is. */
export interface WorkstreamEdit {
  readonly title?: string
  readonly brief?: string
  readonly stage?: KnownWorkstreamStage
  readonly links?: ReadonlyArray<Link>
  readonly idempotencyKey: string
}

const knownStages: ReadonlyArray<KnownWorkstreamStage> = ["backlog", "active", "done"]

type Field = "title" | "brief" | "stage" | "links"

interface LinkDraft {
  readonly target: string
  readonly label: string
}

function Editor({
  workstream,
  onSave,
  onCancel,
  blocked
}: {
  readonly workstream: Workstream
  readonly onSave: (fields: Omit<WorkstreamEdit, "idempotencyKey">) => void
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
  const [stage, setStageDraft] = useState<string>(workstream.stage)
  const [links, setLinksDraft] = useState<ReadonlyArray<LinkDraft>>(
    workstream.links.map(({ target, label }) => ({ target, label: label ?? "" }))
  )
  const setTitle = (next: string) => {
    touch("title")
    setTitleDraft(next)
  }
  const setBrief = (next: string) => {
    touch("brief")
    setBriefDraft(next)
  }
  const setStage = (next: string) => {
    touch("stage")
    setStageDraft(next)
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
    const nextLinks = links
      .filter((link) => link.target.trim() !== "")
      .map(({ target, label }) => ({
        target: target.trim(),
        ...(label.trim() === "" ? {} : { label: label.trim() })
      }))
    onSave({
      ...(touched.has("title") ? { title: title.trim() } : {}),
      ...(touched.has("brief") ? { brief } : {}),
      ...(touched.has("stage") ? { stage: stage as KnownWorkstreamStage } : {}),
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
      <fieldset className="flex flex-col gap-2">
        <legend id={`${id}-stage`} className="mb-2 text-sm font-medium">
          Stage
        </legend>
        <RadioGroup
          aria-labelledby={`${id}-stage`}
          value={stage}
          onValueChange={(value) => setStage(value as string)}
          className="flex flex-wrap gap-4"
        >
          {knownStages.map((candidate) => (
            <Label key={candidate} className="font-normal">
              <RadioGroupItem value={candidate} />
              {stageLabel(candidate)}
            </Label>
          ))}
        </RadioGroup>
      </fieldset>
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
          onClick={() => setLinks((before) => [...before, { target: "", label: "" }])}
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
 * A workstream's stage, brief and links, with its editor. An edit shows at
 * once over the record while it is pending (decision 0022), and goes back if
 * the Coordinator refuses it; a reply that was lost offers Retry, with the
 * same edit under the same key.
 */
export function WorkstreamDetails({
  workstream,
  onEdit,
  unavailable
}: {
  /** With any edit pending shown over it (`withPendingWorkstream`). */
  readonly workstream: WorkstreamRow
  readonly onEdit: (
    input: WorkstreamEdit
  ) => Promise<{ readonly cursor: number; readonly confirmation: string }>
  /** Why nothing can be changed now, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}) {
  const [editing, setEditing] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const { state, run, retry } = useWorkstreamAction(`edit:${workstream.id}`, onEdit, {
    // The row has reached the edit's place in the log, or gone past it.
    shows: (answer) => workstream.cursor >= answer.cursor
  })
  const sending = state?.status === "sending"
  const close = () => {
    setEditing(false)
    requestAnimationFrame(() => editButton.current?.focus())
  }
  return (
    <section aria-label="About the workstream" className="flex flex-col gap-3">
      {editing ? (
        <Editor
          workstream={workstream}
          blocked={unavailable}
          onCancel={close}
          onSave={(fields) => {
            close()
            if (Object.keys(fields).length === 0) return
            void run({ ...fields, idempotencyKey: crypto.randomUUID() })
          }}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="rounded-sm border px-1.5 py-px text-xs font-medium">
              {stageLabel(workstream.stage)}
            </span>
            {sending ? (
              <span role="status" className="text-xs text-muted-foreground">
                Saving…
              </span>
            ) : null}
            <Button
              ref={editButton}
              type="button"
              variant="outline"
              size="xs"
              className="ml-auto"
              disabled={sending || unavailable !== undefined}
              focusableWhenDisabled
              title={unavailable}
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
          </div>
          {workstream.brief.trim() === "" ? (
            <p className="text-sm text-muted-foreground">No brief.</p>
          ) : (
            <Markdown text={workstream.brief} />
          )}
          <LinkList links={workstream.links} label="Links" />
        </>
      )}
      <ActionFeedback
        state={state}
        unavailable={unavailable}
        onRetry={retry === undefined ? undefined : () => void retry()}
        unconfirmed="Saved. The Workstream Coordinator's feed has not shown it yet."
      />
    </section>
  )
}
