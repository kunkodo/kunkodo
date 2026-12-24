/**
 * Joins a session's updates into its transcript.
 *
 * The Agent Manager logs what an agent says as it arrives: one row for each
 * piece of a message, of a thought and of a tool call's output
 * (agent-manager-core 0013). A client reads the same rows whether it follows
 * the session live or replays it. `Transcript` folds them, in cursor order,
 * into the entries that a person reads.
 *
 * Nothing here does I/O, reads a clock or draws a random number: the same
 * updates always give the same entries. A `Transcript` keeps what it has
 * folded, so each update costs what it touches and no more.
 *
 * **Finished or in flight** (repo-scaffolding 0022). The log never says that a
 * message is over, so that is worked out from what follows it:
 *
 * - A message or a thought is in flight from its first piece. It is finished
 *   by the first of: a piece of another message, a new tool call, the session
 *   waiting for the user (`requires_action`), the end of the turn (`idle`) and
 *   the closing of the session. Each suggests the agent has moved on.
 * - A tool call is in flight until its status is `completed`, `failed` or
 *   `cancelled` *and* the log has moved on to something else. Both drivers send
 *   more after the status: Claude the output and then the diff of an edit,
 *   Codex the diff of a file change and the output of an MCP call. The end of
 *   the turn and the closing of the session finish every call.
 * - Everything else is finished as it arrives. A request waits for its
 *   resolution as a finished entry, which the resolution then changes.
 *
 * That is a guess about when to stop expecting pieces, and nothing depends on
 * its being right: a piece that comes for a finished entry changes that entry,
 * and `apply` reports it as changed.
 *
 * **Going on from what was kept.** Finished entries and a `TranscriptCheckpoint`
 * are enough to make a `Transcript` again (`Transcript.from`). In-flight pieces
 * stay in memory. So the checkpoint's cursor is the one before the
 * oldest entry in flight, and the updates from there are folded once more.
 * Each entry knows the last cursor that changed it (`through`), which is how a
 * piece that it already has is told from a new one.
 */
import { isDroppedPromptsNotice, isUnreadablePromptNotice } from "@kunkodo/protocol"
import type {
  AgentEvent,
  Checkout,
  ContentBlock,
  IdempotencyKey,
  MessageId,
  PermissionOutcome,
  PermissionRequest,
  Plan,
  Prompt,
  PromptOrigin,
  QuestionOutcome,
  QuestionRequest,
  QuestionRequestId,
  SessionConfig,
  SessionState,
  SessionUpdate,
  SessionUpdateEnvelope,
  StopReason,
  ToolCallContent,
  ToolCallId,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
  UserMessageId
} from "@kunkodo/protocol"

type Update<Kind extends SessionUpdate["sessionUpdate"]> = Extract<
  SessionUpdate,
  { readonly sessionUpdate: Kind }
>

/** What every entry has. */
interface Stamp {
  /** Its own in its session, and the same for as long as the entry lives. */
  readonly id: string
  /** The cursor of its first piece, which is its place in the transcript. */
  readonly cursor: number
  /** The cursor of the last update that changed it. */
  readonly through: number
  /** When its first piece was logged, in Unix milliseconds. */
  readonly timestamp: number
  /** When the update at `through` was logged. */
  readonly updatedAt: number
  /**
   * The bytes left out of its updates in the Coordinator's copy, which bounds
   * each one (team-coordinator 0022). Absent where every update came whole.
   */
  readonly cut?: number
}

/** How a request ended. */
export interface Resolution<Outcome> {
  readonly outcome: Outcome
  readonly timestamp: number
  /**
   * The cursor of the update that settled it. Without one, this is the
   * client's own answer, shown while it is on its way to the Agent Manager.
   */
  readonly cursor?: number
}

export interface UserMessageEntry extends Stamp {
  readonly type: "user_message"
  readonly messageId: UserMessageId
  /** Null when the log has the message without what it said. */
  readonly content: ReadonlyArray<ContentBlock> | null
  /**
   * The workflow step whose prompt it is, and what started the run where the
   * agent was told that with it (workflows 0015). `content` is then the
   * step's prompt alone.
   */
  readonly workflow?: Omit<Extract<PromptOrigin, { readonly type: "workflow" }>, "type">
}

export interface EventEntry extends Stamp {
  readonly type: "event"
  readonly messageId: UserMessageId
  readonly event: AgentEvent
}

/**
 * A prompt that this client has sent and the log does not have yet. Only a
 * client makes one (`pendingPrompt`). It stands at the end of the transcript.
 */
export interface PendingPromptEntry extends Stamp {
  readonly type: "pending_prompt"
  readonly key: IdempotencyKey
  readonly content: Prompt
}

/** Text that came in pieces is one block. Other blocks stay as they came. */
export interface AgentMessageEntry extends Stamp {
  readonly type: "agent_message"
  readonly messageId: MessageId
  readonly content: ReadonlyArray<ContentBlock>
}

/**
 * An agent's id is its own only among messages, or only among thoughts: Claude
 * gives a message and the thought before it the same one. So the two are
 * entries of their own.
 */
export interface AgentThoughtEntry extends Stamp {
  readonly type: "agent_thought"
  readonly messageId: MessageId
  readonly content: ReadonlyArray<ContentBlock>
}

export interface ToolCallEntry extends Stamp {
  readonly type: "tool_call"
  readonly toolCallId: ToolCallId
  readonly name?: string
  readonly title?: string
  readonly kind?: ToolKind
  readonly status?: ToolCallStatus
  readonly content: ReadonlyArray<ToolCallContent>
  readonly locations?: NonNullable<ToolCallUpdate["locations"]>
  readonly rawInput?: NonNullable<ToolCallUpdate["rawInput"]>
  readonly rawOutput?: NonNullable<ToolCallUpdate["rawOutput"]>
  /**
   * The question that this call asks, which Claude logs as a call as well. A
   * client that shows the question hides the call.
   */
  readonly questionId?: QuestionRequestId
}

/** A plan as one update had it. `TranscriptStatus.plans` says which is the latest. */
export interface PlanEntry extends Stamp {
  readonly type: "plan"
  readonly plan: Plan
}

export interface PermissionEntry extends Stamp {
  readonly type: "permission"
  readonly request: PermissionRequest
  readonly resolution?: Resolution<PermissionOutcome>
}

export interface QuestionEntry extends Stamp {
  readonly type: "question"
  readonly request: QuestionRequest
  readonly resolution?: Resolution<QuestionOutcome>
}

export interface NoticeEntry extends Stamp {
  readonly type: "notice"
  readonly severity: Update<"notice">["severity"]
  readonly title: string
  readonly description?: string
}

export interface ConfigEntry extends Stamp {
  readonly type: "config"
  readonly config: SessionConfig
  /** The config before, where the log had said it. */
  readonly previous?: SessionConfig
}

export interface SessionInfoEntry extends Stamp {
  readonly type: "session_info"
  readonly title?: string
  readonly closedAt?: number
  readonly checkout?: Checkout
}

/** A turn that ended, and how. */
export interface TurnEndEntry extends Stamp {
  readonly type: "turn_end"
  readonly stopReason: StopReason
  readonly error?: { readonly code: number; readonly message: string }
}

export type TranscriptEntry =
  | UserMessageEntry
  | EventEntry
  | PendingPromptEntry
  | AgentMessageEntry
  | AgentThoughtEntry
  | ToolCallEntry
  | PlanEntry
  | PermissionEntry
  | QuestionEntry
  | NoticeEntry
  | ConfigEntry
  | SessionInfoEntry
  | TurnEndEntry

export interface Usage {
  readonly used?: number
  readonly size?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

/** A plan as it is now. */
export interface CurrentPlan {
  readonly cursor: number
  readonly timestamp: number
  readonly plan: Plan
}

/**
 * What a session's log says of the session itself, as of the last update
 * folded. A field is missing until the log has said it: the list of sessions
 * has the session's state and config from the start.
 */
export interface TranscriptStatus {
  /** Original omitted-content count for each cut update, keyed by its cursor. */
  readonly cuts?: Readonly<Record<string, number>>
  readonly state?: SessionState
  readonly config?: SessionConfig
  readonly title?: string
  readonly closedAt?: number
  readonly checkout?: Checkout
  readonly usage?: Usage
  /** Accepted user messages that are still waiting to be dispatched. */
  readonly waitingPrompts?: ReadonlyArray<UserMessageId>
  /** By plan id. Each has an entry of its own at `cursor`, and older ones before it. */
  readonly plans: Readonly<Record<string, CurrentPlan>>
}

/**
 * What to keep, beside the finished entries, to go on later.
 * `Transcript.from` takes it back.
 */
export interface TranscriptCheckpoint {
  /**
   * Where to read the log on from: the cursor before the oldest entry in
   * flight, or the last one folded when nothing is in flight.
   */
  readonly cursor: number
  /** The last cursor whose finished entries and status are kept. */
  readonly head: number
  readonly status: TranscriptStatus
}

/** What one update did. */
export interface TranscriptChange {
  /** The finished entries that it made or changed, each as it is now. */
  readonly finished: ReadonlyArray<TranscriptEntry>
  /** Whether the entries in flight are other than before. */
  readonly inFlight: boolean
  /** Whether the status is other than before. */
  readonly status: boolean
}

const unchanged: TranscriptChange = { finished: [], inFlight: false, status: false }

/** The order of a transcript: by place, and among pending prompts by time. */
export const compareEntries = (a: TranscriptEntry, b: TranscriptEntry) =>
  a.cursor - b.cursor || a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** A prompt on its way, as an entry at the end of the transcript. */
export const pendingPrompt = (
  key: IdempotencyKey,
  content: Prompt,
  now: number
): PendingPromptEntry => ({
  id: `pending:${key}`,
  type: "pending_prompt",
  key,
  content,
  cursor: Number.MAX_SAFE_INTEGER,
  through: Number.MAX_SAFE_INTEGER,
  timestamp: now,
  updatedAt: now
})

export const userMessageEntryId = (messageId: string) => `user:${messageId}`
export const permissionEntryId = (requestId: string) => `permission:${requestId}`
export const questionEntryId = (requestId: string) => `question:${requestId}`

/** The same without the keys that hold nothing, so that equal entries are equal. */
const compact = <T extends object>(value: {
  readonly [K in keyof T]: T[K] | (undefined extends T[K] ? undefined : never)
}): T => {
  const kept: Record<string, unknown> = {}
  for (const [key, held] of Object.entries(value)) if (held !== undefined) kept[key] = held
  // The one cast here: the keys left are those of T that hold a value.
  return kept as T
}

/** A patch as the protocol has it: no key keeps, null clears, a value replaces. */
const patched = <T>(before: T | undefined, next: T | null | undefined): T | undefined =>
  next === undefined ? before : next === null ? undefined : next

const appendBlock = (
  blocks: ReadonlyArray<ContentBlock>,
  next: ContentBlock
): ReadonlyArray<ContentBlock> => {
  const last = blocks.at(-1)
  return next.type === "text" && last?.type === "text"
    ? [...blocks.slice(0, -1), { type: "text", text: last.text + next.text }]
    : [...blocks, next]
}

const appendOutput = (
  items: ReadonlyArray<ToolCallContent>,
  next: ToolCallContent
): ReadonlyArray<ToolCallContent> => {
  const last = items.at(-1)
  return next.type === "content" &&
    next.content.type === "text" &&
    last?.type === "content" &&
    last.content.type === "text"
    ? [
        ...items.slice(0, -1),
        { type: "content", content: { type: "text", text: last.content.text + next.content.text } }
      ]
    : [...items, next]
}

const ended = new Set<string>(["completed", "failed", "cancelled"])

/**
 * A session's transcript, as far as its updates have been folded. Give
 * `apply` each update in cursor order. One that comes again changes nothing.
 */
export class Transcript {
  private last = 0
  private head = 0
  private current: TranscriptStatus = { plans: {} }
  /** Every finished entry, by id: a later piece can change any of them. */
  private readonly finished = new Map<string, TranscriptEntry>()
  /** The entries in flight, oldest first. */
  private readonly open = new Map<string, TranscriptEntry>()
  /** Of those, the messages and thoughts. */
  private readonly telling = new Set<string>()
  /** Of those, the tool calls that have ended and wait for the log to move on. */
  private readonly settling = new Set<string>()
  /** The questions that tool calls ask, to mark each call whenever it comes. */
  private readonly asked = new Map<string, QuestionRequestId>()
  private shown: ReadonlyArray<TranscriptEntry> | undefined

  // What the update being folded has done so far.
  private changed: Array<TranscriptEntry> = []
  private moved = false
  private told = false
  /** What was left out of the update being folded. */
  private leftOut = 0

  /**
   * Goes on from a checkpoint, and the finished entries that were kept with
   * it. What this client put there itself is left out: a prompt on its way,
   * and an answer that the log has not confirmed.
   */
  static from(checkpoint: TranscriptCheckpoint, entries: Iterable<TranscriptEntry>): Transcript {
    const transcript = new Transcript()
    transcript.last = checkpoint.cursor
    transcript.head = Math.max(checkpoint.head, checkpoint.cursor)
    transcript.current = checkpoint.status
    for (const kept of entries) {
      if (kept.type === "pending_prompt") continue
      let entry = kept
      if (
        (kept.type === "permission" || kept.type === "question") &&
        kept.resolution !== undefined &&
        kept.resolution.cursor === undefined
      ) {
        const { resolution: _, ...request } = kept
        entry = request
      }
      transcript.finished.set(entry.id, entry)
      if (entry.type === "question") {
        transcript.asked.set(entry.request.toolCallId, entry.request.id)
      }
    }
    return transcript
  }

  /** The cursor of the last update folded. Read the log on from here. */
  get cursor(): number {
    return this.last
  }

  get status(): TranscriptStatus {
    return this.current
  }

  /** The entries in flight, oldest first. The same array until one changes. */
  get inFlight(): ReadonlyArray<TranscriptEntry> {
    return (this.shown ??= [...this.open.values()])
  }

  /** What to keep with the finished entries so far. */
  checkpoint(): TranscriptCheckpoint {
    const [oldest] = this.open.values()
    return {
      cursor: oldest === undefined ? this.last : oldest.cursor - 1,
      head: this.head,
      status: this.current
    }
  }

  /** The whole transcript in order, finished and in flight. */
  entries(): ReadonlyArray<TranscriptEntry> {
    return [...this.finished.values(), ...this.open.values()].toSorted(compareEntries)
  }

  apply({
    cursor,
    timestamp,
    update,
    cut
  }: SessionUpdateEnvelope & { readonly cut?: number | null }): TranscriptChange {
    if (cursor <= this.last) return unchanged
    this.last = cursor
    // An update from before the checkpoint's head is here a second time. What
    // it did to the status and to finished entries is kept, and only what was
    // in flight is made again.
    const replayed = cursor <= this.head
    if (!replayed) this.head = cursor
    this.changed = []
    this.moved = false
    this.told = false
    this.leftOut = cut ?? 0
    if (!replayed && cut != null) this.say({ cuts: { ...this.current.cuts, [cursor]: cut } })
    const at = { cursor, timestamp }

    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.piece("agent_message", `message:${update.messageId}`, update, at)
        break
      case "agent_thought_chunk":
        this.piece("agent_thought", `thought:${update.messageId}`, update, at)
        break
      case "tool_call_update": {
        const { sessionUpdate: _, toolCallId, ...patch } = update
        this.tool(toolCallId, at, (before) => ({
          name: patched(before?.name, patch.name),
          title: patched(before?.title, patch.title),
          kind: patched(before?.kind, patch.kind),
          status: patched(before?.status, patch.status),
          content: patched(before?.content, patch.content) ?? [],
          locations: patched(before?.locations, patch.locations),
          rawInput: patched(before?.rawInput, patch.rawInput),
          rawOutput: patched(before?.rawOutput, patch.rawOutput)
        }))
        break
      }
      case "tool_call_content_chunk":
        this.tool(update.toolCallId, at, (before) => ({
          name: before?.name,
          title: before?.title,
          kind: before?.kind,
          status: before?.status,
          content: appendOutput(before?.content ?? [], update.content),
          locations: before?.locations,
          rawInput: before?.rawInput,
          rawOutput: before?.rawOutput
        }))
        break
      case "user_message": {
        this.settle()
        const id = userMessageEntryId(update.messageId)
        const before = this.finished.get(id)
        if (before !== undefined && before.through >= cursor) break
        if (!replayed && before === undefined) {
          this.say({ waitingPrompts: [...(this.current.waitingPrompts ?? []), update.messageId] })
        }
        const event =
          update.origin?.type === "event"
            ? update.origin.event
            : before?.type === "event"
              ? before.event
              : undefined
        if (event !== undefined) {
          this.keep({
            id,
            type: "event",
            messageId: update.messageId,
            event,
            ...this.stamp(before, at)
          })
          break
        }
        const known = before?.type === "user_message" ? before : undefined
        const { origin } = update
        const workflow =
          origin?.type === "workflow"
            ? {
                step: origin.step,
                ...(origin.trigger === undefined ? {} : { trigger: origin.trigger })
              }
            : known?.workflow
        // The first block is the trigger as the agent reads it.
        const told = workflow?.trigger === undefined ? 0 : 1
        this.keep({
          id,
          type: "user_message",
          messageId: update.messageId,
          content:
            update.content === undefined && known !== undefined
              ? known.content
              : (update.content?.slice(told) ?? null),
          ...(workflow === undefined ? {} : { workflow }),
          ...this.stamp(before, at)
        })
        break
      }
      case "permission_request":
        this.settle()
        this.once(permissionEntryId(update.request.id), at, (stamp) => ({
          ...stamp,
          type: "permission",
          request: update.request
        }))
        break
      case "question_request": {
        this.settle()
        const { request } = update
        this.once(questionEntryId(request.id), at, (stamp) => ({
          ...stamp,
          type: "question",
          request
        }))
        this.asked.set(request.toolCallId, request.id)
        const call = this.get(`tool:${request.toolCallId}`)
        if (call?.type === "tool_call" && call.questionId !== request.id) {
          this.replace({ ...call, questionId: request.id })
        }
        break
      }
      case "permission_resolved": {
        this.settle()
        const before = this.finished.get(permissionEntryId(update.requestId))
        if (before?.type !== "permission" || before.through >= cursor) break
        this.keep({
          ...before,
          ...this.stamp(before, at),
          resolution: { outcome: update.outcome, timestamp, cursor }
        })
        break
      }
      case "question_resolved": {
        this.settle()
        const before = this.finished.get(questionEntryId(update.requestId))
        if (before?.type !== "question" || before.through >= cursor) break
        this.keep({
          ...before,
          ...this.stamp(before, at),
          resolution: { outcome: update.outcome, timestamp, cursor }
        })
        break
      }
      case "plan_update": {
        this.settle()
        const { plan } = update
        this.once(`plan:${cursor}`, at, (stamp) => ({ ...stamp, type: "plan", plan }))
        if (!replayed && plan.type !== "unknown") {
          this.say({ plans: { ...this.current.plans, [plan.planId]: { ...at, plan } } })
        }
        break
      }
      case "usage_update": {
        this.settle()
        if (replayed) break
        const before = this.current.usage
        const usage = compact<Usage>({
          used: patched(before?.used, update.used),
          size: patched(before?.size, update.size),
          cost: patched(before?.cost, update.cost)
        })
        this.say({ usage })
        break
      }
      case "config_option_update": {
        this.settle()
        const previous = this.current.config
        this.once(`config:${cursor}`, at, (stamp) =>
          compact<ConfigEntry>({ ...stamp, type: "config", config: update.config, previous })
        )
        if (!replayed) this.say({ config: update.config })
        break
      }
      case "session_info_update": {
        const { title, closedAt, checkout } = update
        if (closedAt === undefined) this.settle()
        else this.finishAll()
        this.once(`info:${cursor}`, at, (stamp) =>
          compact<SessionInfoEntry>({ ...stamp, type: "session_info", title, closedAt, checkout })
        )
        if (!replayed) {
          this.say(
            compact<Partial<TranscriptStatus>>({
              title: title ?? this.current.title,
              closedAt: closedAt ?? this.current.closedAt,
              waitingPrompts: closedAt === undefined ? this.current.waitingPrompts : [],
              checkout: checkout ?? this.current.checkout
            })
          )
        }
        break
      }
      case "state_update": {
        const { state, stopReason, error } = update
        if (state === "idle") this.finishAll()
        else {
          this.settle()
          if (state === "requires_action") this.finishTelling()
        }
        if (state === "idle" && stopReason !== undefined) {
          this.once(`turn:${cursor}`, at, (stamp) =>
            compact<TurnEndEntry>({ ...stamp, type: "turn_end", stopReason, error })
          )
        }
        if (!replayed && this.current.state !== state) {
          const previous = this.current.state
          const waiting = this.current.waitingPrompts
          // Dispatch writes running from idle (or as the first state update).
          // Running after requires_action only resumes the current turn.
          if (
            state === "running" &&
            (previous === undefined || previous === "idle") &&
            waiting?.length
          ) {
            this.say({ waitingPrompts: waiting.slice(1) })
          }
          this.say({ state })
        }
        break
      }
      case "notice": {
        this.settle()
        const { severity, title, description } = update
        if (!replayed && this.current.waitingPrompts?.length) {
          if (isDroppedPromptsNotice(update)) {
            // Only those it names: events can stay waiting behind them.
            const dropped = update.droppedMessageIds
            this.say({
              waitingPrompts:
                dropped === undefined
                  ? []
                  : this.current.waitingPrompts.filter((id) => !dropped.includes(id))
            })
          }
          if (isUnreadablePromptNotice(update)) {
            this.say({ waitingPrompts: this.current.waitingPrompts.slice(1) })
          }
        }
        this.once(`notice:${cursor}`, at, (stamp) =>
          compact<NoticeEntry>({ ...stamp, type: "notice", severity, title, description })
        )
        break
      }
      case "unknown":
        // Only advance the cursor. This might be part of an existing call.
        break
    }

    if (this.moved) this.shown = undefined
    return this.changed.length === 0 && !this.moved && !this.told
      ? unchanged
      : { finished: this.changed, inFlight: this.moved, status: this.told }
  }

  private get(id: string) {
    return this.open.get(id) ?? this.finished.get(id)
  }

  private stamp(
    before: Stamp | undefined,
    at: { cursor: number; timestamp: number }
  ): Omit<Stamp, "id"> {
    const cut = (before?.cut ?? 0) + this.leftOut
    return {
      cursor: before?.cursor ?? at.cursor,
      through: at.cursor,
      timestamp: before?.timestamp ?? at.timestamp,
      updatedAt: at.timestamp,
      ...(cut === 0 ? {} : { cut })
    }
  }

  /** Writes a finished entry. */
  private keep(entry: TranscriptEntry) {
    this.finished.set(entry.id, entry)
    this.changed.push(entry)
  }

  /** Puts an entry where it already is: in flight or finished. */
  private replace(entry: TranscriptEntry) {
    if (this.open.has(entry.id)) {
      this.open.set(entry.id, entry)
      this.moved = true
    } else this.keep(entry)
  }

  /** An entry that one update makes whole. A second time, it is there. */
  private once(
    id: string,
    at: { cursor: number; timestamp: number },
    make: (stamp: Stamp) => TranscriptEntry
  ) {
    if (this.finished.has(id)) return
    this.keep(make({ ...this.stamp(undefined, at), id }))
  }

  private say(change: Partial<TranscriptStatus>) {
    this.current = { ...this.current, ...change }
    this.told = true
  }

  private finish(id: string) {
    const entry = this.open.get(id)
    if (entry === undefined) return
    this.open.delete(id)
    this.telling.delete(id)
    this.settling.delete(id)
    this.moved = true
    this.keep(entry)
  }

  /** The log has moved on from the tool calls that have ended, but for one. */
  private settle(except?: string) {
    for (const id of this.settling) if (id !== except) this.finish(id)
  }

  /** The agent has moved on from what it was saying, but for one message. */
  private finishTelling(except?: MessageId) {
    for (const id of this.telling) {
      const entry = this.open.get(id)
      const same =
        (entry?.type === "agent_message" || entry?.type === "agent_thought") &&
        entry.messageId === except
      if (!same) this.finish(id)
    }
  }

  private finishAll() {
    for (const id of this.open.keys()) this.finish(id)
  }

  private piece(
    type: "agent_message" | "agent_thought",
    id: string,
    update: Update<"agent_message_chunk" | "agent_thought_chunk">,
    at: { cursor: number; timestamp: number }
  ) {
    this.settle()
    // A message and its thought have the same id, and their pieces can cross.
    this.finishTelling(update.messageId)
    const before = this.get(id)
    if (before !== undefined && before.through >= at.cursor) return
    const entry: AgentMessageEntry | AgentThoughtEntry = {
      ...this.stamp(before, at),
      id,
      type,
      messageId: update.messageId,
      content:
        before?.type === "agent_message" || before?.type === "agent_thought"
          ? appendBlock(before.content, update.content)
          : [update.content]
    }
    if (this.finished.has(id)) return this.keep(entry)
    this.open.set(id, entry)
    this.telling.add(id)
    this.moved = true
  }

  private tool(
    toolCallId: ToolCallId,
    at: { cursor: number; timestamp: number },
    change: (before: ToolCallEntry | undefined) => {
      readonly [K in ToolField]: ToolCallEntry[K] | undefined
    } & {
      readonly content: ToolCallEntry["content"]
    }
  ) {
    const id = `tool:${toolCallId}`
    this.settle(id)
    const found = this.get(id)
    const before = found?.type === "tool_call" ? found : undefined
    // A call that starts ends what the agent was saying.
    if (before === undefined) this.finishTelling()
    if (before !== undefined && before.through >= at.cursor) return
    const entry = compact<ToolCallEntry>({
      ...this.stamp(before, at),
      id,
      type: "tool_call",
      toolCallId,
      ...change(before),
      questionId: before?.questionId ?? this.asked.get(toolCallId)
    })
    if (this.finished.has(id)) return this.keep(entry)
    this.open.set(id, entry)
    if (entry.status !== undefined && ended.has(entry.status)) this.settling.add(id)
    else this.settling.delete(id)
    this.moved = true
  }
}

type ToolField = "name" | "title" | "kind" | "status" | "locations" | "rawInput" | "rawOutput"
