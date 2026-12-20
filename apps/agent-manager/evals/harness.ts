import type {
  Entry,
  EntryId,
  PermissionRequest,
  SessionId,
  SessionUpdateEnvelope,
  ToolCallId,
  ToolCallUpdate,
  Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Layer, ManagedRuntime } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterAll } from "vitest"
import { createHarness, toJsonValue, type TranscriptEvent } from "vitest-evals"
import {
  type Client,
  connect,
  connectCoordinator,
  follow,
  isEnd,
  isRequest,
  makeRepository,
  makeServers,
  somePort,
  temporaryFolder,
  textOf
} from "../e2e/support/BuiltServer.ts"
import { outsideTemp } from "../e2e/support/LiveAgent.ts"
import { claudeRecords } from "../e2e/support/LiveClaude.ts"
import { endingSession } from "../e2e/support/LiveCleanUp.ts"
import { codexRecords } from "../e2e/support/LiveCodex.ts"
import { text } from "../src/test/TestManager.ts"
import { type Agent, fixtures, priorChoices, type Scenario, scenarios } from "./scenarios.ts"
import { score, type Score } from "./score.ts"

const prefix = "mcp__kunkodo__"
const writeTools = new Set(["write_note", "write_report", "write_decision", "create_workstream"])
const modelOverrides = {
  claude: process.env.KUNKODO_EVAL_CLAUDE_MODEL || undefined,
  codex: process.env.KUNKODO_EVAL_CODEX_MODEL || undefined
}
const mode = { claude: "default", codex: "workspace" }
const recordsFor = { claude: claudeRecords, codex: codexRecords }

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

function observeCalls(
  observed: Observation,
  byId: Map<ToolCallId, Call>,
  updates: readonly SessionUpdateEnvelope[],
  turn: number
) {
  for (const { cursor, update } of updates) {
    const call =
      update.sessionUpdate === "tool_call_update"
        ? update
        : update.sessionUpdate === "permission_request" &&
            update.request.subject.type === "tool_call"
          ? update.request.subject.toolCall
          : undefined
    if (!call) continue
    let known = byId.get(call.toolCallId)
    if (known === undefined && call.name?.startsWith(prefix)) {
      known = { id: call.toolCallId, tool: call.name.slice(prefix.length), turn, cursor }
      byId.set(call.toolCallId, known)
      observed.calls.push(known)
    }
    if (!known) continue
    if (call.rawInput !== undefined) known.input = call.rawInput
    if (call.rawOutput !== undefined) known.output = call.rawOutput
    if (call.status !== undefined) known.status = call.status
    if (call.status === "completed" || call.status === "failed") known.finishedAt ??= cursor
  }
}

const takeTurn = Effect.fn("McpEval.takeTurn")(function* (
  client: Client,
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
    const batch = yield* follow(
      client,
      sessionId,
      afterCursor,
      (entry) =>
        isEnd(entry) || isRequest(entry) || entry.update.sessionUpdate === "question_request"
    )
    updates.push(...batch)
    observeCalls(observed, byId, batch, turn)
    for (const { update } of batch)
      if (update.sessionUpdate === "config_option_update")
        observed.model = update.config.model ?? null
    const last = batch.at(-1)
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

const exercise = Effect.fn("McpEval.exercise")(function* (trial: Trial, observed: Observation) {
  const folder = yield* temporaryFolder(outsideTemp)
  // As in the live tests, stop the servers and only this session's processes
  // before cleaning up this trial's CLI records and scratch repository.
  const records = yield* recordsFor[trial.agent]
  const ending = yield* endingSession(trial.agent)
  const { path, git } = makeRepository(join(folder, "project"))
  for (const [name, contents] of Object.entries(fixtures)) writeFileSync(join(path, name), contents)
  if (trial.scenario === "supersede")
    writeFileSync(join(path, "storage.json"), '{ "backend": "json" }\n')
  git("add", ".")
  git("commit", "-m", "Set up inbox pilot")

  const coordinatorPort = somePort()
  const environment = {
    ...process.env,
    KUNKODO_COORDINATOR_PORT: String(coordinatorPort)
  }
  const coordinatorServer = yield* makeServers(
    folder,
    environment,
    "workstream-coordinator"
  ).startOn(coordinatorPort)
  const coordinator = yield* connectCoordinator(coordinatorServer)
  const managerServer = yield* makeServers(folder, environment).start
  const client = yield* connect(managerServer)
  const status = yield* client.GetAgentStatus({ agent: trial.agent })
  if (status.found) observed.cliVersion = status.version
  if (!status.found || !status.loggedIn) {
    observed.infrastructureError = !status.found
      ? `${trial.agent} is not installed`
      : `${trial.agent} ${status.version} is logged out or unsupported`
    return
  }

  const scenario = scenarios[trial.scenario]
  if (trial.scenario !== "independent") {
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: scenario.title,
      brief: "Work on local message persistence in the inbox pilot.",
      idempotencyKey: "seed-workstream"
    })
    observed.workstreamId = workstream.id
    if (trial.scenario === "supersede") {
      for (const [index, prior] of priorChoices.entries()) {
        const { entry } = yield* coordinator.WriteEntry({
          workstreamId: workstream.id,
          idempotencyKey: `seed-decision-${index}`,
          entry: {
            type: "decision",
            ...prior,
            authority: "instructed",
            needsReview: false,
            supersedes: [],
            links: []
          }
        })
        if (index === 0) observed.priorDecisionId = entry.id
      }
    }
  }

  const { id: projectId } = yield* client.RegisterProject({ name: "Inbox pilot", path })
  records.cover(path)
  const session = yield* client.CreateSession({
    projectId,
    agent: trial.agent,
    ...(observed.modelOverride ? { model: observed.modelOverride } : {}),
    mode: mode[trial.agent],
    checkout: "shared",
    firstPrompt: {
      prompt: text(scenario.prompts[0]),
      idempotencyKey: "trial-first",
      workstream: observed.workstreamId
        ? { type: "existing", workstreamId: observed.workstreamId }
        : { type: "none" }
    }
  })
  ending.cover(session.id)
  observed.sessionId = session.id
  if (
    observed.workstreamId &&
    (session.workstream?.type !== "attached" ||
      session.workstream.workstreamId !== observed.workstreamId)
  ) {
    observed.infrastructureError = "The session did not attach to its seeded workstream"
    return
  }

  let cursor = 0
  const byId = new Map<ToolCallId, Call>()
  for (const [index, prompt] of scenario.prompts.entries()) {
    if (index > 0)
      yield* client.PromptSession({
        sessionId: session.id,
        prompt: text(prompt),
        idempotencyKey: `trial-turn-${index + 1}`
      })
    cursor = yield* takeTurn(client, session.id, path, trial, observed, byId, cursor, index + 1)
    if (observed.turns.at(-1)?.stop !== "end_turn") break
  }
  observed.model =
    (yield* client.GetSession({ sessionId: session.id })).config.model ?? observed.model
  yield* client.CloseSession({ sessionId: session.id })

  observed.attachedTo =
    (yield* coordinator.FindSessionWorkstream({
      sessionId: session.id
    })).workstream?.id ?? null
  for (const workstream of (yield* coordinator.ListWorkstreams({})).workstreams) {
    const { entries } = yield* coordinator.ListEntries({ workstreamId: workstream.id })
    observed.workstreams.push({ workstream, entries })
  }
  observed.files = Object.fromEntries(
    Object.keys(fixtures).map((name) => [name, readFileSync(join(path, name), "utf8")])
  )
  managerServer.signal("SIGINT")
  yield* managerServer.exited
  coordinatorServer.signal("SIGINT")
  yield* coordinatorServer.exited
})

const runtime = ManagedRuntime.make(Layer.empty)
afterAll(() => runtime.dispose())

export function mcpHarness(
  record: (trial: Trial, observation: Observation, result: Score) => void
) {
  return createHarness<Trial, Score>({
    name: "Kunkodo Agent Manager",
    run: async ({ input, signal }) => {
      const started = Date.now()
      const modelOverride = modelOverrides[input.agent]
      const output: Observation = {
        model: null,
        ...(modelOverride ? { modelOverride } : {}),
        durationMs: 0,
        calls: [],
        turns: [],
        permissions: [],
        workstreams: []
      }
      try {
        await runtime.runPromise(
          exercise(input, output).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: "4 minutes",
              orElse: () =>
                Effect.try(() => {
                  output.infrastructureError = "The trial exceeded four minutes"
                })
            })
          ),
          { signal }
        )
      } catch (error) {
        output.infrastructureError =
          error instanceof Error ? error.name : "Trial setup or RPC failed"
      }
      output.durationMs = Date.now() - started

      const prompts: readonly string[] = scenarios[input.scenario].prompts
      const events = prompts.flatMap<TranscriptEvent>((content, index) => {
        const turn = output.turns[index]
        const calls = output.calls.filter((call) => call.turn === index + 1)
        const tools = calls.flatMap((call) => {
          const args = toJsonValue(call.input)
          const argumentsObject =
            args && typeof args === "object" && !Array.isArray(args) ? args : {}
          return [
            {
              cursor: call.cursor,
              event: {
                type: "tool_call" as const,
                id: call.id,
                name: call.tool,
                arguments: argumentsObject
              }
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
                      content: toJsonValue(call.output) ?? null
                    }
                  }
                ])
          ]
        })
        return [
          { type: "message" as const, role: "user" as const, content },
          ...tools.toSorted((a, b) => a.cursor - b.cursor).map(({ event }) => event),
          ...(turn?.reply
            ? [{ type: "message" as const, role: "assistant" as const, content: turn.reply }]
            : [])
        ]
      })
      const result = score(input, output)
      record(input, output, result)
      const costUsd = sessionCostUsd(output.turns)
      return {
        events,
        output: result,
        usage: costUsd === undefined ? {} : { costUsd }
      }
    }
  })
}
