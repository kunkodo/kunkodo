import type {
  AgentCliMissing,
  AgentCliTooOld,
  AgentError,
  AgentKind,
  AgentMode,
  AgentModel,
  AgentNotLoggedIn,
  AgentStatus,
  InvalidConfigOption,
  QuestionOutcome,
  QuestionRequest,
  PermissionOutcome,
  PermissionRequest,
  ToolCallSubject,
  Prompt,
  SessionConfig,
  SessionId,
  SessionUpdate,
  ToolCallId,
  UserMessageId
} from "@kunkodo/protocol"
import { type Effect, Schema, type Scope, type Stream } from "effect"
import type { KunkodoEndpoint } from "./AgentMcp.ts"

export interface OpenOptions {
  /** Kunkodo's own id. It marks every process the agent starts. */
  readonly sessionId: SessionId
  readonly cwd: string
  readonly config: SessionConfig
  readonly nativeSessionId?: string
  /**
   * Kunkodo's MCP server, with the token of this process alone. Give it to
   * the agent in the options of this process, never in a settings file
   * (`AgentMcp.ts`, workstream-coordinator-core 0019).
   */
  readonly kunkodo: KunkodoEndpoint
  /**
   * A checker session (decision-review 0003): read-only whatever its mode,
   * with the checker's MCP tools, and nothing ever asks the engineer. The
   * driver refuses a request rather than show it.
   */
  readonly checker?: boolean
}

export interface DriverTurn {
  readonly messageId: UserMessageId
  readonly prompt: Prompt
  /** Manager-supplied context, separate from the user's words. */
  readonly context?: string
  /**
   * The prompt is an event (decision-review 0014): a `<kunkodo-event>`
   * element, not the engineer's words. A driver whose agent does not take the
   * MCP server's instructions gives it the trust rule (`eventTrustRule`).
   */
  readonly event?: boolean
}

export type DriverUpdate = Extract<
  SessionUpdate,
  {
    sessionUpdate:
      | "agent_message_chunk"
      | "agent_thought_chunk"
      | "tool_call_update"
      | "tool_call_content_chunk"
      | "plan_update"
      | "usage_update"
      | "notice"
  }
>

export type TurnEnded = { readonly type: "turn_ended" } & (
  | {
      readonly stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"
    }
  | {
      readonly stopReason: "error"
      readonly error: { readonly code: number; readonly message: string }
    }
)

// The manager assigns and persists request ids. Until then the
// toolCallId identifies a pending request within this driver session.
export type DriverEvent =
  | { readonly type: "native_session_id"; readonly nativeSessionId: string }
  | { readonly type: "update"; readonly update: DriverUpdate }
  | (Omit<PermissionRequest, "id" | "sessionId" | "subject"> & {
      readonly type: "permission_requested"
      readonly subject: ToolCallSubject
      readonly answer: (outcome: PermissionOutcome) => Effect.Effect<void>
    })
  | { readonly type: "permission_withdrawn"; readonly toolCallId: ToolCallId }
  | (Omit<QuestionRequest, "id" | "sessionId"> & {
      readonly type: "question_requested"
      readonly answer: (outcome: QuestionOutcome) => Effect.Effect<void>
    })
  | { readonly type: "question_withdrawn"; readonly toolCallId: ToolCallId }
  | TurnEnded
  /**
   * The config in effect changed, whoever changed it, with the whole config as
   * it is now. Send it also for a change `setConfig` made, above all for one
   * that lands after `setConfig` has failed. The last one sent is the truth.
   */
  | { readonly type: "config_changed"; readonly config: SessionConfig }
  /**
   * This process must not run another turn: open a new one before the next. A
   * turn that `startTurn` was given before still runs to its end. Afterwards
   * `startTurn` refuses, and the rest works as before.
   *
   * A process that is given up during a turn sends it before `turn_ended`: the
   * manager could start the next turn before it hears that `events` has failed.
   *
   * Send it before `setConfig` returns, or during a turn. The manager starts no
   * turn meanwhile, so no prompt meets a process that has just been retired. At
   * any other time it can cross a prompt on its way, whose turn then fails, as
   * it would if the process had exited.
   */
  | { readonly type: "retired" }

export interface DriverSession {
  /** One consumer. Unexpected process exit fails the stream. */
  readonly events: Stream.Stream<DriverEvent, AgentError>
  /** The manager waits for turn_ended before submitting another prompt. */
  readonly startTurn: (turn: DriverTurn) => Effect.Effect<void, AgentError>
  readonly interrupt: Effect.Effect<void, AgentError>
  /**
   * Returns the config that took effect, which may not be the one asked for:
   * the user must never be shown a mode the agent is not in. A driver whose
   * running turn keeps the config it has says so with a notice.
   */
  readonly setConfig: (
    config: SessionConfig
  ) => Effect.Effect<SessionConfig, InvalidConfigOption | AgentError>
}

/**
 * The agent no longer has the session `nativeSessionId` names, so it can only
 * be opened without it. Fail with this for that case alone: the manager then
 * starts the agent with no memory of the session. Any other failure to resume
 * is an `AgentError`, which keeps the id for the next try. Internal to the
 * Agent Manager.
 */
export class AgentSessionLost extends Schema.TaggedError<
  AgentSessionLost,
  { readonly brand: unique symbol }
>()("AgentSessionLost", {}) {}

export type OpenError =
  | AgentCliMissing
  | AgentCliTooOld
  | AgentNotLoggedIn
  | AgentError
  | AgentSessionLost

export interface AgentDriver {
  readonly kind: AgentKind
  readonly defaultConfig: SessionConfig
  /**
   * The mode of a checker session: one of `modes` that never asks the
   * engineer. With `OpenOptions.checker` the driver makes it read-only too.
   */
  readonly checkerMode: string
  readonly validateConfig: (config: SessionConfig) => Effect.Effect<void, InvalidConfigOption>
  /**
   * Every mode that `validateConfig` takes, for a client to offer. `loosens`
   * is true where the agent does, without asking the engineer, something that
   * it asks about in the mode of `defaultConfig`.
   */
  readonly modes: ReadonlyArray<AgentMode>
  /**
   * The models that the agent itself offers now, each one that `validateConfig`
   * takes. It starts a process of the agent's CLI for this alone, without a
   * session, and ends it. Fails when the agent cannot be asked.
   */
  readonly listModels: Effect.Effect<ReadonlyArray<AgentModel>, AgentError>
  /** What to offer when the agent cannot be asked: names that it always takes. */
  readonly fallbackModels: ReadonlyArray<AgentModel>
  readonly status: Effect.Effect<AgentStatus, AgentError>
  /**
   * Ends what earlier processes of a session left running, as when the Agent
   * Manager was killed. Fails when something does not end. Call it before
   * `open`, and never while the session has a process: it would end that too.
   */
  readonly endLeftovers: (sessionId: SessionId) => Effect.Effect<void, AgentError>
  /** Pass a validated config. The caller owns one scope per process. */
  readonly open: (options: OpenOptions) => Effect.Effect<DriverSession, OpenError, Scope.Scope>
}
