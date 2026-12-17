import type { AgentOptions, ConfigId, Project, SessionSummary } from "@kunkodo/protocol"
import { useId, useLayoutEffect, useRef, useState } from "react"
import { agentName } from "../../lib/agents.ts"
import { describeError } from "../../lib/errors.ts"
import { activityLabel, activityOf, sessionTitle } from "../../lib/sessions.ts"
import { words } from "../../lib/transcript.ts"
import { LoosensWarning } from "../agents/Warnings.tsx"
import { ActivityIcon } from "../shell/ActivityIcon.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"

export interface SessionHeaderProps {
  readonly session: SessionSummary
  readonly project?: Project | undefined
  readonly options?: AgentOptions | undefined
  readonly optionsError?: unknown
  readonly onOptions: () => void
  readonly onRename: (title: string) => Promise<unknown>
  readonly onConfig: (key: ConfigId, value: string) => Promise<unknown>
  readonly onClose: () => Promise<unknown>
  readonly onRemove: () => Promise<unknown>
}

type Editor = ConfigId | "rename" | "close" | "remove"

export function SessionHeader({
  session,
  project,
  options,
  optionsError,
  onOptions,
  onRename,
  onConfig,
  onClose,
  onRemove
}: SessionHeaderProps) {
  const selectId = useId()
  const [editor, setEditor] = useState<Editor>()
  const heading = useRef<HTMLHeadingElement>(null)
  const opener = useRef<HTMLButtonElement | HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    if (editor !== undefined || !opener.current) return
    const button = opener.current
    opener.current = null
    if (button.isConnected && !(button instanceof HTMLButtonElement && button.disabled))
      button.focus()
    else heading.current?.focus()
  }, [editor])
  const [draft, setDraft] = useState("")
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const { config, checkout } = session
  const activity = activityOf(session)
  const closed = activity === "closed"
  const title = sessionTitle(session)
  const stateLabel =
    activity === "idle" && session.state !== "idle" ? words(session.state) : activityLabel[activity]
  const items = editor === "model" ? options?.models : options?.modes
  const chosenMode =
    editor === "mode" ? options?.modes.find((mode) => mode.id === draft) : undefined
  const running = activity === "working" || activity === "needs-input"
  const modeName = options?.modes.find((mode) => mode.id === config.mode)?.name ?? config.mode
  const modelName =
    options?.models.find((model) => model.id === config.model)?.name ??
    config.model ??
    "Agent default"

  const choose = (button: HTMLButtonElement, next: Editor, value = "") => {
    if (busy) return
    opener.current = button
    setFailure(undefined)
    setDraft(value)
    setEditor(next === editor ? undefined : next)
    if (next === "mode" || next === "model") onOptions()
  }

  async function save() {
    if (!editor || busy) return
    setBusy(true)
    setFailure(undefined)
    try {
      switch (editor) {
        case "rename":
          await onRename(draft.trim())
          break
        case "model":
        case "mode":
          await onConfig(editor, draft)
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
      setFailure(describeError(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <header data-slot="session-header" className="shrink-0 border-b bg-background px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span aria-hidden="true">
          <ActivityIcon activity={activity} />
        </span>
        <h1 ref={heading} tabIndex={-1} className="min-w-0 font-medium wrap-anywhere outline-none">
          {title}
        </h1>
        <span className="text-xs text-muted-foreground">
          {agentName(session.agent)}
          {project ? ` · ${project.name}` : ""} · {stateLabel}
        </span>
        <div className="flex flex-wrap gap-1 sm:ml-auto">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={editor === "rename"}
            onClick={(event) => choose(event.currentTarget, "rename", session.title)}
          >
            Rename
          </Button>
          {!closed && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={editor === "close"}
              onClick={(event) => choose(event.currentTarget, "close")}
            >
              Close session
            </Button>
          )}
          {closed && checkout.type === "worktree" && !checkout.removed && (
            <Button
              type="button"
              size="xs"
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
          type="button"
          size="xs"
          variant="outline"
          aria-expanded={editor === "model"}
          disabled={closed}
          onClick={(event) => choose(event.currentTarget, "model", config.model)}
        >
          Model: {modelName}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-expanded={editor === "mode"}
          disabled={closed}
          onClick={(event) => choose(event.currentTarget, "mode", config.mode)}
        >
          Mode: {modeName}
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
          aria-label={
            editor === "model" || editor === "mode"
              ? `Change ${editor}`
              : `${editor} session action`
          }
          className="mt-2 space-y-2 rounded-md border bg-card p-3 text-sm"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          {editor === "rename" && (
            <label className="block space-y-1">
              <span>Session name</span>
              <Input
                value={draft}
                onChange={(event) => setDraft(event.currentTarget.value)}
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
                value={draft}
                disabled={busy || items === undefined || closed}
                onChange={(event) => setDraft(event.currentTarget.value)}
                className="block w-full rounded border bg-background px-2 py-1.5"
              >
                {!items?.some(({ id }) => id === draft) && (
                  <option value={draft} disabled>
                    {draft || "Agent default"}
                  </option>
                )}
                {items?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                {items?.find(({ id }) => id === draft)?.description}
              </p>
              {options === undefined && optionsError === undefined && (
                <p role="status">Loading agent options…</p>
              )}
              {optionsError !== undefined && (
                <p role="alert">
                  {describeError(optionsError)}{" "}
                  <Button type="button" variant="outline" size="xs" onClick={onOptions}>
                    Retry options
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
            <p>Closing ends the session permanently.{running && " The active turn will stop."}</p>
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
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              variant={editor === "remove" || editor === "close" ? "destructive" : "default"}
              focusableWhenDisabled={busy}
              disabled={
                busy ||
                (editor === "rename" && !draft.trim()) ||
                ((editor === "model" || editor === "mode") &&
                  (closed || draft === config[editor] || !items?.some(({ id }) => id === draft)))
              }
            >
              {busy
                ? "Saving…"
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
              disabled={busy}
              onClick={() => setEditor(undefined)}
            >
              Keep unchanged
            </Button>
          </div>
        </form>
      )}
    </header>
  )
}
