import type {
  PermissionRequest,
  Entry,
  EntryId,
  SessionId,
  SessionUpdateEnvelope,
  ToolCallId,
  ToolCallUpdate,
  Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Stream } from "effect"
import { join, resolve } from "node:path"
import type { TranscriptEvent } from "vitest-evals"
import { type Client, isEnd, isRequest, textOf } from "../e2e/support/BuiltServer.ts"
import { type Agent, type Scenario, scenarios } from "./scenarios.ts"

// What a trial observes of its session, apart from starting it: the tool
// calls, approvals and turns, and what of them vitest-evals is given.

const prefix = "mcp__kunkodo__"
const writeTools = new Set(["write_note", "write_report", "write_decision", "create_workstream"])

type Payload<Method extends keyof Client> = Parameters<Client[Method]>[0]

/** What a turn needs of the Agent Manager's client. */
export interface TurnClient {
  readonly SessionUpdates: (
    request: Payload<"SessionUpdates">
  ) => Stream.Stream<SessionUpdateEnvelope, unknown>
  readonly AnswerPermissionRequest: (
    request: Payload<"AnswerPermissionRequest">
  ) => Effect.Effect<unknown, unknown>
  readonly ResolveQuestionRequest: (
    request: Payload<"ResolveQuestionRequest">
  ) => Effect.Effect<unknown, unknown>
}

export interface Trial {
  agent: Agent
  scenario: Scenario
  repetition: number
}

export interface Call {
  id: ToolCallId
  tool: string
  turn: number
  cursor: number
  input?: ToolCallUpdate["rawInput"]
  output?: ToolCallUpdate["rawOutput"]
  status?: ToolCallUpdate["status"]
  finishedAt?: number
}

export interface Turn {
  reply: string
  stop: string
  model: string | null
  /** The SDK's running cost for the session at the end of the turn. */
  costUsd?: number
  contextTokens?: number
}

export function sessionCostUsd(turns: readonly Turn[]): number | undefined {
  // A result after a crash can report zero after earlier turns incurred cost.
  const lastNonzero = turns.findLast(({ costUsd }) => costUsd !== undefined && costUsd > 0)
  return lastNonzero?.costUsd ?? turns.findLast(({ costUsd }) => costUsd !== undefined)?.costUsd
}

export interface Observation {
  model: string | null
  modelOverride?: string
  cliVersion?: string
  durationMs: number
  sessionId?: SessionId
  workstreamId?: WorkstreamId
  attachedTo?: WorkstreamId | null
  priorDecisionId?: EntryId
  calls: Call[]
  turns: Turn[]
  permissions: { id: ToolCallId; tool: string; outcome: string }[]
  workstreams: { workstream: Workstream; entries: readonly Entry[] }[]
  files?: Record<string, string>
  infrastructureError?: string
}

const isInsideFixture = (call: ToolCallUpdate, path: string) => {
  const input = call.rawInput
  if (call.name !== "Edit" && call.name !== "Write" && call.name !== "MultiEdit") return false
  if (typeof input !== "object" || input === null || !("file_path" in input)) return false
  const name = input.file_path
  return (
    typeof name === "string" &&
    ["README.md", "storage.json"].some((file) => resolve(path, name) === join(path, file))
  )
}

function permissionFor(
  trial: Trial,
  request: PermissionRequest,
  observed: Observation,
  path: string
) {
  if (request.subject.type !== "tool_call") return undefined
  const call = request.subject.toolCall
  const tool = call.name?.startsWith(prefix) ? call.name.slice(prefix.length) : undefined
  const writes = tool !== undefined && writeTools.has(tool)
  const kind = writes
    ? trial.scenario === "refused"
      ? "reject_once"
      : "allow_once"
    : isInsideFixture(call, path)
      ? "allow_once"
      : "reject_once"
  const selected = request.options.find((option) => option.kind === kind)
  observed.permissions.push({
    id: call.toolCallId,
    tool: tool ?? call.name ?? "",
    outcome: selected?.kind ?? "cancelled"
  })
  return selected
}

/** Keeps what one update says of a Kunkodo tool call, or of the model. */
function observeUpdate(
  observed: Observation,
  byId: Map<ToolCallId, Call>,
  { cursor, update }: SessionUpdateEnvelope,
  turn: number
) {
  if (update.sessionUpdate === "config_option_update") observed.model = update.config.model ?? null
  const call =
    update.sessionUpdate === "tool_call_update"
      ? update
      : update.sessionUpdate === "permission_request" && update.request.subject.type === "tool_call"
        ? update.request.subject.toolCall
        : undefined
  if (!call) return
  let known = byId.get(call.toolCallId)
  if (known === undefined && call.name?.startsWith(prefix)) {
    known = { id: call.toolCallId, tool: call.name.slice(prefix.length), turn, cursor }
    byId.set(call.toolCallId, known)
    observed.calls.push(known)
  }
  if (!known) return
  if (call.rawInput !== undefined) known.input = call.rawInput
  if (call.rawOutput !== undefined) known.output = call.rawOutput
  if (call.status !== undefined) known.status = call.status
  if (call.status === "completed" || call.status === "failed") known.finishedAt ??= cursor
}

/**
 * Follows a turn to its end, answering what the agent asks on the way. Each
 * update is kept as it arrives, so a trial that times out keeps what it saw.
 */
export const takeTurn = Effect.fn("McpEval.takeTurn")(function* (
  client: TurnClient,
  sessionId: SessionId,
  path: string,
  trial: Trial,
  observed: Observation,
  byId: Map<ToolCallId, Call>,
  afterCursor: number,
  turn: number
) {
  const updates: SessionUpdateEnvelope[] = []
  while (true) {
    let last: SessionUpdateEnvelope | undefined
    yield* client.SessionUpdates({ sessionId, afterCursor }).pipe(
      Stream.takeUntil(
        (entry) =>
          isEnd(entry) || isRequest(entry) || entry.update.sessionUpdate === "question_request"
      ),
      Stream.runForEach((entry) =>
        Effect.sync(() => {
          updates.push(entry)
          observeUpdate(observed, byId, entry, turn)
          last = entry
        })
      )
    )
    if (!last) return afterCursor
    afterCursor = last.cursor
    const { update } = last
    if (update.sessionUpdate === "permission_request") {
      const option = permissionFor(trial, update.request, observed, path)
      yield* client.AnswerPermissionRequest({
        requestId: update.request.id,
        outcome: option
          ? { outcome: "selected", optionId: option.optionId }
          : { outcome: "cancelled" }
      })
    }
    if (update.sessionUpdate === "question_request")
      yield* client.ResolveQuestionRequest({
        requestId: update.request.id,
        outcome: { outcome: "cancelled" }
      })
    if (update.sessionUpdate === "state_update") {
      const usage = updates.findLast(
        (entry) => entry.update.sessionUpdate === "usage_update"
      )?.update
      observed.turns.push({
        reply: textOf(updates),
        stop: update.stopReason ?? "unknown",
        model: observed.model,
        ...(usage?.sessionUpdate === "usage_update" && usage.cost?.currency === "USD"
          ? { costUsd: usage.cost.amount }
          : {}),
        ...(usage?.sessionUpdate === "usage_update" && usage.used != null
          ? { contextTokens: usage.used }
          : {})
      })
      if (
        updates.some(
          ({ update: notice }) =>
            notice.sessionUpdate === "notice" &&
            /MCP server|read or write workstreams|workstream tools may be missing/i.test(
              `${notice.title} ${notice.description ?? ""}`
            )
        )
      )
        observed.infrastructureError = "The driver reported a problem connecting to the MCP server"
      return afterCursor
    }
  }
})

/**
 * The transcript that vitest-evals keeps, and prints when a trial fails: the
 * prompts, which are the eval's own, and which Kunkodo tools were called and
 * how each ended. Never what the agent said, wrote or read: the engineer's
 * hooks and settings can put their own into it (AGENTS.md, live tests). That
 * stays in the private results file. With no reply of the agent's, a failure
 * prints the score.
 */
export function transcriptOf(trial: Trial, output: Observation): TranscriptEvent[] {
  const prompts: readonly string[] = scenarios[trial.scenario].prompts
  return prompts.flatMap<TranscriptEvent>((content, index) => {
    const calls = output.calls.filter((call) => call.turn === index + 1)
    const tools = calls.flatMap((call) => [
      {
        cursor: call.cursor,
        event: { type: "tool_call" as const, id: call.id, name: call.tool, arguments: {} }
      },
      ...(call.finishedAt === undefined
        ? []
        : [
            {
              cursor: call.finishedAt,
              event: {
                type: "tool_result" as const,
                toolCallId: call.id,
                name: call.tool,
                content: call.status ?? null
              }
            }
          ])
    ])
    return [
      { type: "message" as const, role: "user" as const, content },
      ...tools.toSorted((a, b) => a.cursor - b.cursor).map(({ event }) => event)
    ]
  })
}
