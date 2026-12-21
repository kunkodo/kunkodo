import type { AgentOptions, ConfigId, Project, SessionSummary } from "@kunkodo/protocol"
import { useId, useLayoutEffect, useRef, useState } from "react"
import { agentName } from "../../lib/agents.ts"
import { describeError } from "../../lib/errors.ts"
import {
  configValueName,
  defaultModel,
  defaultModelLabel,
  modeName,
  modelName
} from "../../lib/options.ts"
import { activityLabel, activityOf, sessionTitle } from "../../lib/sessions.ts"
import { words } from "../../lib/transcript.ts"
import { LoosensWarning, modeOptionText } from "../agents/Warnings.tsx"
import { connectionNoticeId } from "../connection/ConnectionNotice.tsx"
import { ActivityIcon } from "../shell/ActivityIcon.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"

export interface SessionHeaderProps {
  readonly session: SessionSummary
  readonly project?: Project | undefined
  readonly options?: AgentOptions | undefined
  readonly optionsError?: unknown
  /** Asks for the agent's modes and models (again, after a failure). */
  readonly onOptions: () => void
  readonly onRename: (title: string) => Promise<unknown>
  readonly onConfig: (key: ConfigId, value: string) => Promise<unknown>
  readonly onClose: () => Promise<unknown>
  readonly onRemove: () => Promise<unknown>
  /** How many of the engineer's prompts wait for their turn: closing drops them. */
  readonly waitingPrompts?: number | undefined
  /** How many events wait for their turn: closing drops them too. */
  readonly waitingEvents?: number | undefined
  /** Why no change can be made now, such as no connection to the Agent Manager. */
  readonly unavailable?: string | undefined
}

type Editor = ConfigId | "rename" | "close" | "remove"

const formName: Record<Editor, string> = {
  rename: "Rename session",
  close: "Close session",
  remove: "Remove worktree",
  model: "Change model",
  mode: "Change mode"
}

const pendingText: Record<Editor, string> = {
  rename: "Saving…",
  close: "Closing…",
  remove: "Removing…",
  model: "Saving…",
  mode: "Saving…"
}

const waitingCount = (count: number, noun: string) =>
  `${count} waiting ${noun}${count === 1 ? "" : "s"}`

/** What closing drops, the engineer's prompts and events counted apart. */
const dropped = (prompts: number, events: number) =>
  prompts + events === 1
    ? `The waiting ${prompts === 1 ? "prompt" : "event"} will be dropped.`
    : `${[
        ...(prompts > 0 ? [waitingCount(prompts, "prompt")] : []),
        ...(events > 0 ? [waitingCount(events, "event")] : [])
      ].join(" and ")} will be dropped.`

export function SessionHeader({
  session,
  project,
  options,
  optionsError,
  onOptions,
  onRename,
  onConfig,
  onClose,
  onRemove,
  waitingPrompts = 0,
  waitingEvents = 0,
  unavailable
}: SessionHeaderProps) {
  const selectId = useId()
  const [editor, setEditor] = useState<Editor>()
  const heading = useRef<HTMLHeadingElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const opener = useRef<HTMLButtonElement | HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    if (editor !== undefined) {
      // Into the editor: its field, or the choice that changes nothing.
      // A select still waiting for the agent's options is disabled: then "Keep unchanged".
      form.current
        ?.querySelector<HTMLElement>("input:not(:disabled), select:not(:disabled), [data-keep]")
        ?.focus()
      return
    }
    if (!opener.current) return
    const button = opener.current
    opener.current = null
    if (button.isConnected && !(button instanceof HTMLButtonElement && button.disabled))
      button.focus()
    else heading.current?.focus()
  }, [editor])
  // The name being typed outlives switching to another action, until saved or dropped.
  const [renameDraft, setRenameDraft] = useState<string>()
  // Unset: the value in effect, which is known only once the options are.
  const [chosenValue, setChosenValue] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const { config, checkout } = session
  const activity = activityOf(session)
  const closed = activity === "closed"
  const title = sessionTitle(session)
  const stateLabel =
    activity === "idle" && session.state !== "idle" ? words(session.state) : activityLabel[activity]
  const fallbackModel = defaultModel(options)
  // The model in effect: none named is the default, where the agent says which.
  const currentModel = config.model ?? fallbackModel?.id ?? ""
  const items =
    editor === "model"
      ? options?.models.map((model) => ({
          id: model.id,
          name: model === fallbackModel ? defaultModelLabel(options, session.agent) : model.name,
          description: model.description
        }))
      : options?.modes.map((mode) => ({
          id: mode.id,
          name: modeOptionText(mode),
          description: mode.description
        }))
  const current = editor === "model" ? currentModel : config.mode
  const configDraft = chosenValue ?? current
  const chosenMode =
    editor === "mode" ? options?.modes.find((mode) => mode.id === configDraft) : undefined
  const running = activity === "working" || activity === "needs-input"
  const renameValue = renameDraft ?? session.title ?? ""

  const choose = (button: HTMLButtonElement, next: Editor) => {
    if (busy) return
    opener.current = button
    setFailure(undefined)
    setChosenValue(undefined)
    setEditor(next === editor ? undefined : next)
    if ((next === "mode" || next === "model") && optionsError !== undefined) onOptions()
  }
  const dismiss = () => {
    if (busy) return
    if (editor === "rename") setRenameDraft(undefined)
    setEditor(undefined)
  }

  async function save() {
    if (!editor || busy || unavailable !== undefined) return
    setBusy(true)
    setFailure(undefined)
    try {
      switch (editor) {
        case "rename":
          await onRename(renameValue.trim())
          setRenameDraft(undefined)
          break
        case "model":
        case "mode":
          await onConfig(editor, configDraft)
          break
        case "close":
          await onClose()
          break
        case "remove":
          await onRemove()
          break
      }
      if (editor === "close" || editor === "remove") opener.current = heading.current
      setEditor(undefined)
    } catch (error) {
      setFailure(describeError(error, configValueName(options)))
    } finally {
      setBusy(false)
    }
  }

  const unchanged =
    editor === "rename"
      ? !renameValue.trim() || renameValue.trim() === (session.title ?? "")
      : editor === "model" || editor === "mode"
        ? closed || configDraft === current || !items?.some(({ id }) => id === configDraft)
        : false
  const actionProps = {
    type: "button",
    size: "xs",
    disabled: unavailable !== undefined,
    focusableWhenDisabled: true,
    "aria-describedby": unavailable === undefined ? undefined : connectionNoticeId
  } as const

  return (
    // Bounded, so that the transcript keeps its room in a small window. The frame
    // does not scroll: the shadow is placed against it, below the header (styles.css).
    <div data-slot="session-header-frame" className="session-header-frame max-h-[45%] shrink-0">
      <header
        data-slot="session-header"
        className="session-header-scroll min-h-0 overflow-y-auto border-b bg-background px-4 py-2"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span aria-hidden="true">
            <ActivityIcon activity={activity} />
          </span>
          <h1
            ref={heading}
            tabIndex={-1}
            // Two lines at most; the whole title is its tooltip, and the rename field.
            title={title}
            className="line-clamp-2 min-w-0 font-medium wrap-anywhere outline-none"
          >
            {title}
          </h1>
          {session.checker === undefined ? null : (
            <span className="rounded-sm border px-1.5 py-px text-xs font-medium text-muted-foreground">
              Checker
            </span>
          )}
          <span className="text-xs text-muted-foreground">
            {agentName(session.agent)}
            {project ? ` · ${project.name}` : ""} · {stateLabel}
          </span>
          <div className="flex flex-wrap gap-1 sm:ml-auto">
            <Button
              {...actionProps}
              variant="ghost"
              aria-expanded={editor === "rename"}
              onClick={(event) => choose(event.currentTarget, "rename")}
            >
              Rename
            </Button>
            {!closed && (
              <Button
                {...actionProps}
                variant="ghost"
                aria-expanded={editor === "close"}
                onClick={(event) => choose(event.currentTarget, "close")}
              >
                Close session
              </Button>
            )}
            {closed && checkout.type === "worktree" && !checkout.removed && (
              <Button
                {...actionProps}
                variant="ghost"
                aria-expanded={editor === "remove"}
                onClick={(event) => choose(event.currentTarget, "remove")}
              >
                Remove worktree
              </Button>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <Button
            {...actionProps}
            variant="outline"
            aria-expanded={editor === "model"}
            disabled={closed || unavailable !== undefined}
            onClick={(event) => choose(event.currentTarget, "model")}
          >
            Model: {modelName(options, config.model, session.agent)}
          </Button>
          <Button
            {...actionProps}
            variant="outline"
            aria-expanded={editor === "mode"}
            disabled={closed || unavailable !== undefined}
            onClick={(event) => choose(event.currentTarget, "mode")}
          >
            Mode: {modeName(options, config.mode)}
          </Button>
          <span
            className="min-w-0 wrap-anywhere text-muted-foreground"
            title={checkout.type === "unknown" ? undefined : checkout.path}
          >
            {checkout.type === "worktree"
              ? `${checkout.branch}${checkout.removed ? " (worktree removed)" : ""} · ${checkout.path}`
              : checkout.type === "shared"
                ? checkout.path
                : `Checkout: ${checkout.raw.type}`}
          </span>
        </div>
        {editor && (
          <form
            ref={form}
            aria-label={formName[editor]}
            className="mt-2 space-y-2 rounded-md border bg-card p-3 text-sm"
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.preventDefault()
              dismiss()
            }}
          >
            {editor === "rename" && (
              <label className="block space-y-1">
                <span>Session name</span>
                <Input
                  value={renameValue}
                  onChange={(event) => {
                    setFailure(undefined)
                    setRenameDraft(event.currentTarget.value)
                  }}
                  required
                  readOnly={busy}
                />
              </label>
            )}
            {(editor === "model" || editor === "mode") && (
              <>
                <label htmlFor={selectId} className="font-medium">
                  New {editor}
                </label>
                <select
                  id={selectId}
                  value={configDraft}
                  disabled={busy || items === undefined || closed}
                  onChange={(event) => {
                    setFailure(undefined)
                    setChosenValue(event.currentTarget.value)
                  }}
                  className="block w-full rounded border bg-background px-2 py-1.5"
                >
                  {!items?.some(({ id }) => id === configDraft) && (
                    <option value={configDraft} disabled>
                      {editor === "model"
                        ? modelName(options, configDraft || undefined, session.agent)
                        : modeName(options, configDraft)}
                    </option>
                  )}
                  {items?.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">
                  {items?.find(({ id }) => id === configDraft)?.description}
                </p>
                {options === undefined && optionsError === undefined && (
                  <p role="status">Loading the agent's modes and models…</p>
                )}
                {optionsError !== undefined && (
                  <p role="alert">
                    {describeError(optionsError)}{" "}
                    <Button type="button" variant="outline" size="xs" onClick={onOptions}>
                      Retry
                    </Button>
                  </p>
                )}
                {editor === "model" && options?.modelsFrom === "fallback" && (
                  <p className="text-xs text-muted-foreground">
                    {options.models.length
                      ? "Showing known models. The agent's model list was unavailable."
                      : "The agent's model list was unavailable."}
                  </p>
                )}
                {chosenMode && <LoosensWarning agent={session.agent} mode={chosenMode} />}
              </>
            )}
            {editor === "close" && (
              <p>
                Closing ends the session permanently.
                {running && " The active turn will stop."}
                {waitingPrompts + waitingEvents > 0 && ` ${dropped(waitingPrompts, waitingEvents)}`}
              </p>
            )}
            {editor === "remove" && checkout.type === "worktree" && (
              <p className="wrap-anywhere">
                Remove the local checkout at <strong>{checkout.path}</strong>? Git-ignored files in
                the checkout are removed with it.
              </p>
            )}
            {failure && (
              <p role="alert" className="whitespace-pre-wrap wrap-anywhere text-destructive">
                {failure}
              </p>
            )}
            {unavailable && <p className="text-xs text-muted-foreground">{unavailable}</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                variant={editor === "remove" || editor === "close" ? "destructive" : "default"}
                focusableWhenDisabled
                disabled={busy || unchanged || unavailable !== undefined}
              >
                {busy
                  ? pendingText[editor]
                  : editor === "close"
                    ? "Close permanently"
                    : editor === "remove"
                      ? "Remove checkout"
                      : "Save"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-keep
                disabled={busy}
                onClick={dismiss}
              >
                Keep unchanged
              </Button>
            </div>
          </form>
        )}
        {/* Below the bottom edge, over the transcript, while more of the header is below it. */}
        <div
          aria-hidden="true"
          data-slot="session-header-shadow"
          className="session-header-shadow"
        />
      </header>
    </div>
  )
}
