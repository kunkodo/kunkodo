// Test support for the session manager: the real stores on a temporary data
// directory, with fake agents and checkouts. Only the tests import this.
import {
  type AgentKind,
  MessageId,
  type PermissionOutcome,
  type Prompt,
  type SessionId,
  type SessionUpdate,
  ToolCallId
} from "@kunkodo/protocol"
import { Duration, Effect, Layer, Stream } from "effect"
import type { SqlClient } from "effect/sql"
import type { DriverEvent } from "../AgentDriver.ts"
import { AgentDrivers } from "../AgentDrivers.ts"
import { Checker } from "../Checker.ts"
import { CheckerStore } from "../CheckerStore.ts"
import { FakeCheckouts } from "./FakeCheckouts.ts"
import { fakeCoordinator } from "./FakeCoordinator.ts"
import { FakeDriver } from "./FakeDriver.ts"
import { fakeSnapshots } from "./FakeSnapshots.ts"
import { McpEndpoint } from "../KunkodoMcp.ts"
import { SessionCheckouts } from "../SessionCheckouts.ts"
import { type CreateSession, SessionManager } from "../SessionManager.ts"
import type { Snapshots } from "../Snapshots.ts"
import { SessionSettings } from "../SessionSettings.ts"
import { seedProject, storesAt, TestStores } from "./TestStores.ts"
import { UpdateFeed } from "../UpdateFeed.ts"

const Settings = Layer.succeed(
  SessionSettings,
  SessionSettings.of({
    idleTimeout: Duration.minutes(10),
    startTimeout: Duration.minutes(1),
    responseTimeout: Duration.seconds(10),
    endTimeout: Duration.seconds(20)
  })
)

/** Where the agents would find the MCP server, which these tests do not run. */
export const testMcpUrl = "http://127.0.0.1:9/mcp"

// Claude alone, so that Codex is a kind without a driver.
const fakesFor = <SnapshotError = never>(
  kind: AgentKind,
  changed: ReadonlyArray<string> = [],
  hooks: Parameters<typeof fakeSnapshots>[1] = {},
  snapshots?: Layer.Layer<Snapshots, SnapshotError>
) =>
  Layer.mergeAll(
    Layer.unwrap(Effect.map(FakeDriver, (driver) => AgentDrivers.layer([driver]))),
    Layer.effect(SessionCheckouts, FakeCheckouts),
    Layer.succeed(McpEndpoint, McpEndpoint.of({ url: testMcpUrl })),
    snapshots ?? fakeSnapshots(changed, hooks),
    Settings
  ).pipe(Layer.provideMerge(Layer.merge(FakeDriver.layerTest(kind), FakeCheckouts.layer)))

const Fakes = fakesFor("claude")

const Manager = SessionManager.layerNoDeps.pipe(Layer.provideMerge(UpdateFeed.layer))

/** A manager with its stores on a new data directory. */
export const TestManager = Manager.pipe(
  Layer.provide(fakeCoordinator()),
  Layer.provideMerge(Fakes),
  Layer.provideMerge(TestStores)
)

/**
 * A manager with the checker beside it, on a new data directory, with the
 * Coordinator given: by default as when there is none. Between any two
 * snapshots, the `changed` paths changed.
 */
export const testChecker = (
  coordinator = fakeCoordinator(),
  updateStore: (store: typeof CheckerStore.Service) => typeof CheckerStore.Service = (store) =>
    store,
  changed: ReadonlyArray<string> = [],
  hooks: Parameters<typeof fakeSnapshots>[1] = {}
) =>
  Checker.layer.pipe(
    Layer.updateService(CheckerStore, updateStore),
    Layer.provideMerge(Manager),
    Layer.provideMerge(coordinator),
    Layer.provideMerge(fakesFor("claude", changed, hooks)),
    Layer.provideMerge(TestStores)
  )

/**
 * The same, on a data directory the test names: providing it twice in a row
 * stops the Agent Manager and starts it again.
 */
export const checkerAt = (dataDir: string, coordinator = fakeCoordinator()) =>
  Checker.layer.pipe(
    Layer.provideMerge(Manager),
    Layer.provideMerge(coordinator),
    Layer.provideMerge(Fakes),
    Layer.provideMerge(storesAt(dataDir))
  )

/**
 * The same on a data directory the test names. Providing it twice in a row
 * stops the Agent Manager and starts it again. `prepare` runs before the
 * manager starts, to script the fakes or to change the database. Between
 * any two snapshots, the `changed` paths changed.
 */
export const managerAt = <E = never, SnapshotError = never>(
  dataDir: string,
  prepare: Effect.Effect<void, E, FakeDriver | SqlClient.SqlClient> = Effect.void,
  coordinator = fakeCoordinator(),
  kind: AgentKind = "claude",
  changed: ReadonlyArray<string> = [],
  snapshots?: Layer.Layer<Snapshots, SnapshotError>
) =>
  Manager.pipe(
    Layer.provide(coordinator),
    Layer.provide(Layer.effectDiscard(prepare)),
    Layer.provideMerge(fakesFor(kind, changed, {}, snapshots)),
    Layer.provideMerge(storesAt(dataDir))
  )

export const text = (value: string): Prompt => [{ type: "text", text: value }]

/** Something the agent says. */
export const says = (value: string): DriverEvent => ({
  type: "update",
  update: {
    sessionUpdate: "agent_message_chunk",
    messageId: MessageId.make("msg_1"),
    content: { type: "text", text: value }
  }
})

export const ended: DriverEvent = { type: "turn_ended", stopReason: "end_turn" }

/** The agent asks to run a tool. `answers` collects what it is told. */
export const asks = (toolCallId: string, answers: PermissionOutcome[] = []): DriverEvent => ({
  type: "permission_requested",
  title: `Run ${toolCallId}?`,
  subject: { type: "tool_call", toolCall: { toolCallId: ToolCallId.make(toolCallId) } },
  options: [
    { optionId: "yes", name: "Yes", kind: "allow_once" },
    { optionId: "no", name: "No", kind: "reject_once" }
  ],
  answer: (outcome) =>
    Effect.sync(() => {
      answers.push(outcome)
    })
})

/** An update in a word or two, so that a test can state a whole transcript. */
export const brief = (update: SessionUpdate): string => {
  switch (update.sessionUpdate) {
    case "state_update":
      return update.stopReason === undefined
        ? update.state
        : `${update.state}: ${update.stopReason}`
    case "user_message":
      return `user: ${(update.content ?? []).map((block) => (block.type === "text" ? block.text : block.type)).join()}`
    case "agent_message_chunk":
      return `agent: ${update.content.type === "text" ? update.content.text : update.content.type}`
    case "notice":
      return `${update.severity}: ${update.title}`
    case "permission_request":
      return `asked: ${update.request.title}`
    case "permission_resolved":
      return update.outcome.outcome === "selected"
        ? `answered: ${update.outcome.optionId}`
        : "answered: cancelled"
    case "config_option_update":
      return `config: ${update.config.model ?? "default"}, ${update.config.mode}`
    case "session_info_update":
      return update.closedAt === undefined ? "info" : "closed"
    default:
      return update.sessionUpdate
  }
}

/** The session's log so far, in brief. */
export const transcript = Effect.fn("transcript")(function* (sessionId: SessionId) {
  const manager = yield* SessionManager
  const { updates } = yield* manager.readUpdates(sessionId, { limit: 10_000 })
  return updates.map(({ update }) => brief(update))
})

/** Waits until the log has the line, `times` times over. Uses the live stream. */
export const logged = Effect.fn("logged")(function* (
  sessionId: SessionId,
  line: string,
  times = 1
) {
  const manager = yield* SessionManager
  yield* manager.updates(sessionId).pipe(
    Stream.filter(({ update }) => brief(update) === line),
    Stream.take(times),
    Stream.runDrain
  )
})

/** Lets every fiber run as far as it can without the clock. */
export const quiet = Effect.forEach(Array.from({ length: 500 }), () => Effect.yieldNow, {
  discard: true
})

/** Creates a session on a new project. */
export const newSession = Effect.fn("newSession")(function* (
  options?: Partial<Omit<CreateSession, "projectId">>
) {
  const manager = yield* SessionManager
  const project = yield* seedProject(`/repos/${yield* Effect.sync(() => repositories++)}`)
  return yield* manager.create({ projectId: project.id, agent: "claude", ...options })
})
let repositories = 0

/** Sends a prompt and waits until the agent has it. */
export const startTurn = Effect.fn("startTurn")(function* (sessionId: SessionId, words = "go") {
  const manager = yield* SessionManager
  const driver = yield* FakeDriver
  yield* manager.prompt(sessionId, text(words))
  const agent = yield* driver.nextSession
  yield* agent.nextTurn
  return agent
})
