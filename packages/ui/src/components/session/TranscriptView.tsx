import type { PendingAction, PointerRow, TranscriptEntry, TranscriptStatus } from "@kunkodo/client"
import type {
  AgentKind,
  AgentOptions,
  EntryId,
  PermissionOutcome,
  QuestionOutcome,
  UserMessageId,
  WorkflowTrigger
} from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual"
import { Scissors } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { modeName, modelName } from "../../lib/options.ts"
import { answerEntry, words, type AnswerFeedback } from "../../lib/transcript.ts"
import { byteCount } from "../../lib/team.ts"
import { Button } from "../ui/button.tsx"
import type { ForgeItemLookup } from "../../hooks/useForge.ts"
import { EventCard } from "./EventCard.tsx"
import { PointerCard } from "./PointerCard.tsx"
import { Markdown } from "./Markdown.tsx"
import { PermissionCard, QuestionCard } from "./RequestCard.tsx"
import { PlainContent, ToolCard } from "./ToolCard.tsx"

/** A recorded outside action, shown after the tool call it was read from. */
interface PointerItem {
  readonly type: "pointer"
  readonly id: string
  readonly pointer: PointerRow
}

type Row = TranscriptEntry | PointerItem

/**
 * The transcript with each outside action after the tool call it was read
 * from (evidence-pointers-jira 0004), or at the end where that call is not in
 * the transcript, in the order the log recorded them.
 */
const withPointers = (
  items: readonly TranscriptEntry[],
  pointers: ReadonlyArray<PointerRow>
): readonly Row[] => {
  if (pointers.length === 0) return items
  const after = new Map<string, PointerItem[]>()
  const loose: PointerItem[] = []
  const calls = new Set(
    items.flatMap((entry) => (entry.type === "tool_call" ? [entry.toolCallId as string] : []))
  )
  for (const pointer of pointers) {
    const item: PointerItem = { type: "pointer", id: `pointer:${pointer.id}`, pointer }
    const call = pointer.body.toolCallId as string
    if (!calls.has(call)) loose.push(item)
    else after.set(call, [...(after.get(call) ?? []), item])
  }
  return [
    ...items.flatMap((entry): Row[] =>
      entry.type === "tool_call" ? [entry, ...(after.get(entry.toolCallId) ?? [])] : [entry]
    ),
    ...loose
  ]
}

interface TranscriptViewProps {
  readonly items: readonly TranscriptEntry[]
  /** The outside actions recorded for the session, in log order. */
  readonly pointers?: ReadonlyArray<PointerRow> | undefined
  /** The session's id, to say an event about one of its own turns as this session's. */
  readonly sessionId?: string | undefined
  /** A cursor of the session's log to open the transcript at, rather than at its end. */
  readonly startAt?: number | undefined
  readonly live?: boolean | undefined
  readonly flowing: ReadonlySet<string>
  readonly transcript: TranscriptStatus
  readonly pending: readonly PendingAction[]
  readonly feedback: Readonly<Record<string, AnswerFeedback>>
  /** The agent's modes and models: rows name them, and plan approvals mark the looser ones. */
  readonly options?: AgentOptions | undefined
  /** The session's agent, to name its default model. */
  readonly agent?: AgentKind | undefined
  /** A decision's name, where the page knows it, for an event's card. */
  readonly decisionName?: ((id: EntryId) => string | undefined) | undefined
  /** What the Coordinator last read of a forge item, for an event's card. */
  readonly forgeItem?: ForgeItemLookup | undefined
  /** No request can be answered: the session is closed. */
  readonly disabled?: boolean | undefined
  /** No answer can be sent now; answers can still be begun. */
  readonly blocked?: boolean | undefined
  /** Whose prompts these are: the reader's own unless it says otherwise. */
  readonly speaker?: string | undefined
  /**
   * The machine the session is on, for the Coordinator's copy of its
   * transcript: requests are answered there, and it has what was cut here.
   */
  readonly copiedFrom?: string | undefined
  readonly onPermission: (
    entry: Extract<TranscriptEntry, { type: "permission" }>,
    outcome: PermissionOutcome
  ) => void
  readonly onQuestion: (
    entry: Extract<TranscriptEntry, { type: "question" }>,
    outcome: QuestionOutcome
  ) => void
}

function PlanRow({
  entry,
  latest
}: {
  readonly entry: Extract<TranscriptEntry, { type: "plan" }>
  readonly latest: boolean
}) {
  const { plan } = entry
  if (plan.type === "unknown")
    return <p className="text-muted-foreground">Plan ({plan.raw.type})</p>
  return (
    <details className="rounded-md border px-3 py-2" open={latest}>
      <summary className="cursor-pointer font-medium">
        {latest ? "Plan" : "Earlier plan revision"}
      </summary>
      <div className="space-y-2 pt-2">
        {plan.type === "markdown" ? (
          <>
            {plan.path && (
              <p className="text-xs wrap-anywhere text-muted-foreground">{plan.path}</p>
            )}
            <Markdown text={plan.content} />
          </>
        ) : (
          <ol className="list-decimal space-y-1 pl-5">
            {plan.entries.map((item, i) => (
              <li key={i} className="wrap-anywhere">
                {item.content}{" "}
                <span className="text-xs text-muted-foreground">
                  · {words(item.status)} · {words(item.priority)} priority
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </details>
  )
}

/** Says that the Coordinator's copy of an entry is not whole (team-coordinator 0005). */
function CutMark({ bytes, place }: { readonly bytes: number; readonly place: string }) {
  return (
    <p className="mt-1.5 flex items-center gap-1.5 text-xs text-amber-800 dark:text-amber-400">
      <Scissors aria-hidden className="size-3 shrink-0" />
      <span>
        Cut in this copy: {byteCount(bytes)} left out. The whole of it is on {place}.
      </span>
    </p>
  )
}

/** What started the run whose step this session is, where it was no event. */
function RunStart({
  trigger,
  speaker
}: {
  readonly speaker: string
  readonly trigger: Exclude<WorkflowTrigger, { readonly type: "event" }>
}) {
  if (trigger.type === "manual")
    return <p className="text-xs text-muted-foreground">{speaker} started this run by hand.</p>
  if (trigger.type === "unknown")
    return (
      <p className="text-xs text-muted-foreground">
        This run was started in a way this version of Kunkodo does not show.
      </p>
    )
  const { sessionId, turn, decisions } = trigger
  return (
    <p className="text-xs text-muted-foreground">
      Started by turn {turn} of{" "}
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId }}
        className="underline underline-offset-2 hover:text-foreground"
      >
        another session
      </Link>
      , which recorded {decisions.length === 1 ? "a decision" : `${decisions.length} decisions`}.
    </p>
  )
}

function TranscriptRow({
  entry,
  flowing,
  transcript,
  waiting,
  pending,
  feedback,
  options,
  agent,
  decisionName,
  forgeItem,
  sessionId,
  disabled,
  blocked,
  speaker = "You",
  copiedFrom,
  onPermission,
  onQuestion
}: Omit<TranscriptViewProps, "items" | "pointers" | "startAt"> & {
  readonly entry: Row
  readonly waiting: ReadonlySet<UserMessageId>
}) {
  switch (entry.type) {
    case "pointer":
      return <PointerCard pointer={entry.pointer} />
    case "pending_prompt":
    case "user_message": {
      const step = entry.type === "user_message" && entry.workflow !== undefined
      const trigger = entry.type === "user_message" ? entry.workflow?.trigger : undefined
      const label =
        entry.type === "pending_prompt"
          ? "Sending…"
          : waiting.has(entry.messageId)
            ? "Waiting for its turn"
            : undefined
      const said = (
        <div className="ml-auto w-fit max-w-full space-y-1 rounded-lg bg-muted px-3 py-2">
          <p className="text-xs font-medium text-muted-foreground">
            {step ? "Workflow step" : speaker}
            {label && ` · ${label}`}
          </p>
          {entry.content === null ? (
            <p className="text-xs text-muted-foreground">Prompt text unavailable</p>
          ) : (
            entry.content.map((block, index) => (
              <div key={index}>
                <PlainContent block={block} />
              </div>
            ))
          )}
        </div>
      )
      if (trigger === undefined) return said
      return (
        <div className="space-y-2">
          {trigger.type === "event" ? (
            <EventCard
              event={trigger.event}
              decisionName={decisionName}
              forgeItem={forgeItem}
              sessionId={sessionId}
            />
          ) : (
            <RunStart trigger={trigger} speaker={speaker} />
          )}
          {said}
        </div>
      )
    }
    case "event":
      return (
        <EventCard
          event={entry.event}
          label={waiting.has(entry.messageId) ? "Waiting for its turn" : undefined}
          decisionName={decisionName}
          forgeItem={forgeItem}
          sessionId={sessionId}
        />
      )
    case "agent_message":
    case "agent_thought": {
      const streaming = flowing.has(entry.id)
      const content = entry.content.map((block, index) =>
        block.type === "text" ? (
          <Markdown text={block.text} streaming={streaming} key={index} />
        ) : (
          <PlainContent block={block} key={index} />
        )
      )
      return entry.type === "agent_thought" ? (
        <details className="text-muted-foreground">
          <summary className="w-fit cursor-pointer text-xs">
            {streaming ? "Thinking…" : "Thoughts"}
          </summary>
          <div className="mt-2 border-l pl-3">{content}</div>
        </details>
      ) : (
        <div className="min-w-0 space-y-2">{content}</div>
      )
    }
    case "tool_call":
      return <ToolCard call={entry} />
    case "plan":
      return (
        <PlanRow
          entry={entry}
          latest={
            entry.plan.type !== "unknown" &&
            transcript.plans[entry.plan.planId]?.cursor === entry.cursor
          }
        />
      )
    case "permission":
      return (
        <PermissionCard
          entry={entry}
          pending={pending}
          feedback={feedback[entry.id]}
          modes={options?.modes}
          disabled={disabled}
          blocked={blocked}
          waitingAt={copiedFrom}
          onAnswer={(outcome) => onPermission(entry, outcome)}
        />
      )
    case "question":
      return (
        <QuestionCard
          entry={entry}
          pending={pending}
          feedback={feedback[entry.id]}
          disabled={disabled}
          blocked={blocked}
          waitingAt={copiedFrom}
          onAnswer={(outcome) => onQuestion(entry, outcome)}
        />
      )
    case "notice":
      return (
        <div
          className={
            entry.severity === "error"
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          <p className="font-medium wrap-anywhere">{entry.title}</p>
          {entry.description && (
            <p className="whitespace-pre-wrap wrap-anywhere">{entry.description}</p>
          )}
        </div>
      )
    case "config":
      return (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {entry.previous === undefined ? (
            `Session configuration · Mode: ${modeName(options, entry.config.mode)} · Model: ${modelName(options, entry.config.model, agent)}`
          ) : (
            <>
              {entry.previous.mode !== entry.config.mode &&
                `Mode set to ${modeName(options, entry.config.mode)}. `}
              {entry.previous.model !== entry.config.model &&
                `Model set to ${modelName(options, entry.config.model, agent)}.`}
            </>
          )}
        </p>
      )
    case "session_info":
      return (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {entry.title && `Session renamed to ${entry.title}. `}
          {entry.closedAt !== undefined && "Session closed. "}
          {entry.checkout?.type === "worktree" && entry.checkout.removed
            ? "Worktree removed."
            : entry.checkout?.type === "shared" || entry.checkout?.type === "worktree"
              ? `Checkout set to ${entry.checkout.path}.`
              : entry.checkout
                ? "Checkout updated."
                : ""}
        </p>
      )
    case "turn_end":
      return (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {entry.stopReason === "end_turn"
            ? "Turn finished"
            : `Turn ended · ${words(entry.stopReason)}`}
          {entry.error && ` · ${entry.error.message}`}
        </p>
      )
  }
}

const noPointers: ReadonlyArray<PointerRow> = []

const stickWithin = 20
const estimateRow = () => 95

function announcement(entry: Row, flowing: ReadonlySet<string>): string | undefined {
  switch (entry.type) {
    case "agent_message": {
      if (flowing.has(entry.id)) return undefined
      const text = entry.content.find((block) => block.type === "text")?.text.trim()
      if (!text) return "New agent message."
      return `New agent message. ${text.slice(0, 160).replace(/\s+/g, " ")}${text.length > 160 ? "…" : ""}`
    }
    case "notice":
      return `Notice. ${entry.title}`
    case "permission":
      return entry.resolution ? undefined : `Permission request. ${entry.request.title}`
    case "question":
      return entry.resolution ? undefined : `New question. ${entry.request.questions[0].question}`
  }
}

function TranscriptAnnouncements({
  live,
  items,
  flowing
}: Pick<TranscriptViewProps, "live" | "flowing"> & { readonly items: readonly Row[] }) {
  const seen = useRef<Set<string> | undefined>(undefined)
  const [spoken, setSpoken] = useState({ sequence: 0, text: "" })
  useEffect(() => {
    if (!live) return
    const previous = seen.current
    const ids = previous ?? new Set<string>()
    const updates = []
    for (const entry of items) {
      if (ids.has(entry.id)) continue
      const message = announcement(entry, flowing)
      if (!message) continue
      ids.add(entry.id)
      updates.push(message)
    }
    seen.current = ids
    if (previous && updates.length) {
      const text =
        updates.length <= 3
          ? updates.join(" ")
          : `${updates.slice(-3).join(" ")} ${updates.length - 3} more transcript updates.`
      setSpoken(({ sequence }) => ({ sequence: sequence + 1, text }))
    }
  }, [live, items, flowing])
  return (
    <div aria-live="polite" aria-atomic="true" className="sr-only">
      <span key={spoken.sequence}>{spoken.text}</span>
    </div>
  )
}

export function TranscriptView({
  items: entries,
  pointers = noPointers,
  startAt,
  live = true,
  ...rowProps
}: TranscriptViewProps) {
  const items = useMemo(() => withPointers(entries, pointers), [entries, pointers])
  const scroll = useRef<HTMLDivElement>(null)
  const initial = useRef(false)
  const [focused, setFocused] = useState<string>()
  const waiting = useMemo(
    () => new Set(rowProps.transcript.waitingPrompts),
    [rowProps.transcript.waitingPrompts]
  )
  // Keep unanswered forms mounted so their drafts survive scrolling. A
  // keyboard-focused row also stays mounted until focus leaves it.
  const active = useMemo(
    () =>
      items.flatMap((entry, index) =>
        (entry.type === "permission" || entry.type === "question") && !entry.resolution
          ? [index]
          : []
      ),
    [items]
  )
  const firstRequest = active.find((index) => {
    const entry = items[index]
    return (
      entry &&
      (entry.type === "permission" || entry.type === "question") &&
      !answerEntry(entry, rowProps.pending, rowProps.feedback[entry.id]).status
    )
  })
  const rangeExtractor = useCallback(
    (range: Range) => {
      const focusedIndex =
        focused === undefined ? -1 : items.findIndex((entry) => entry.id === focused)
      return [
        ...new Set([
          ...defaultRangeExtractor(range),
          ...active,
          ...(focusedIndex < 0 ? [] : [focusedIndex])
        ])
      ].toSorted((a, b) => a - b)
    },
    [items, active, focused]
  )
  // The virtualizer owns mutable measurements and updates this component.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: items.length,
    getScrollElement: () => scroll.current,
    estimateSize: estimateRow,
    getItemKey: useCallback((index: number) => items[index]?.id ?? index, [items]),
    overscan: 5,
    rangeExtractor,
    anchorTo: "end",
    followOnAppend: true,
    scrollEndThreshold: stickWithin
  })
  // Opened at a turn ("Open in session", evidence-pointers-jira 0002): at the
  // first row from its cursor, with the keyboard there, once it is loaded;
  // unless the engineer went on meanwhile (a pointer, a key or input
  // anywhere, their own and so trusted), which a late transcript never takes
  // from them.
  const interrupted = useRef(false)
  useEffect(() => {
    if (startAt === undefined) return
    // Only the engineer's own: an event a script dispatches is not trusted.
    const stop = (event: Event) => {
      if (event.isTrusted) interrupted.current = true
    }
    const events = ["pointerdown", "keydown", "input"] as const
    for (const event of events) document.addEventListener(event, stop, true)
    return () => {
      for (const event of events) document.removeEventListener(event, stop, true)
    }
  }, [startAt])
  const startIndex =
    startAt === undefined
      ? -1
      : items.findIndex(
          (entry) =>
            entry.type !== "pointer" && entry.type !== "pending_prompt" && entry.cursor >= startAt
        )
  useLayoutEffect(() => {
    if (items.length === 0 || initial.current) return
    if (startAt === undefined || interrupted.current) {
      initial.current = true
      virtualizer.scrollToEnd()
      return
    }
    if (startIndex < 0) return
    initial.current = true
    virtualizer.scrollToIndex(startIndex, {
      align: "start",
      onSettled: () => {
        if (interrupted.current) return
        scroll.current
          ?.querySelector<HTMLElement>(`[data-index="${startIndex}"]`)
          ?.focus({ preventScroll: true })
      }
    })
  }, [items.length, virtualizer, startAt, startIndex])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <TranscriptAnnouncements live={live} items={items} flowing={rowProps.flowing} />
      <div
        ref={scroll}
        role="region"
        aria-label="Transcript"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
      >
        {items.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">No messages yet.</p>
        ) : (
          <ol
            aria-label="Messages and activity"
            className="relative mx-auto max-w-4xl"
            style={{ height: virtualizer.getTotalSize() }}
          >
            {virtualizer.getVirtualItems().map(({ key, index, start }) => {
              const entry = items[index]
              if (!entry) return null
              return (
                <li
                  key={String(key)}
                  data-index={index}
                  data-entry-id={entry.id}
                  ref={virtualizer.measureElement}
                  aria-posinset={index + 1}
                  aria-setsize={items.length}
                  className="absolute inset-x-0 top-0 px-4 py-2 text-sm"
                  style={{ transform: `translateY(${start}px)` }}
                  onFocus={() => setFocused(entry.id)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined)
                  }}
                  tabIndex={-1}
                >
                  <TranscriptRow entry={entry} waiting={waiting} {...rowProps} />
                  {rowProps.copiedFrom === undefined ||
                  entry.type === "pointer" ||
                  entry.cut === undefined ? null : (
                    <CutMark bytes={entry.cut} place={rowProps.copiedFrom} />
                  )}
                </li>
              )
            })}
          </ol>
        )}
      </div>
      {items.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2 border-t px-4 py-1.5">
          {firstRequest !== undefined && rowProps.copiedFrom === undefined && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                virtualizer.scrollToIndex(firstRequest, {
                  align: "start",
                  onSettled: () => {
                    scroll.current
                      ?.querySelector<HTMLElement>(`[data-index="${firstRequest}"]`)
                      ?.focus({ preventScroll: true })
                  }
                })
              }}
            >
              Go to request
            </Button>
          )}
          <Button type="button" variant="ghost" size="xs" onClick={() => virtualizer.scrollToEnd()}>
            Latest
          </Button>
        </div>
      )}
    </div>
  )
}
