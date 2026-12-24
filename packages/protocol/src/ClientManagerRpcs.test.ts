import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { Rpc, RpcSchema } from "effect/rpc"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  AgentDefaults,
  AgentOptions,
  CheckerAgentChanged,
  CheckerSettings,
  ClientManagerRpcs,
  maxCheckerRulesLength,
  PermissionRequestId,
  ProjectId,
  Session,
  SessionId,
  SessionListUpdate,
  SessionUpdateEnvelope,
  UserMessageId,
  WorkflowRunId,
  WorkflowRunUpdate,
  WorkstreamId
} from "./index.ts"

const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const projectId = ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const messageId = UserMessageId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const requestId = PermissionRequestId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0b")

type ErrorSchema =
  | typeof Schema.Never
  | { readonly identifier: string }
  | { readonly members: ReadonlyArray<ErrorSchema> }

const errorNames = (schema: ErrorSchema): Array<string> => {
  if ("members" in schema) return schema.members.flatMap(errorNames)
  if ("identifier" in schema) return [schema.identifier]
  assert.strictEqual(schema, Schema.Never)
  return []
}

const read = ["SessionNotFound", "StoreError"]
const start = ["AgentCliMissing", "AgentCliTooOld", "AgentNotLoggedIn", "AgentError"]
const answer = [
  "PermissionRequestNotFound",
  "PermissionAlreadyAnswered",
  "InvalidPermissionOption",
  "StoreError"
]
const workflow = ["WorkflowRequestError", "StoreError"]
const expectedErrors = {
  Health: [],
  Shutdown: [],
  GetAgentStatus: ["AgentError"],
  GetAgentOptions: ["AgentError"],
  GetAgentDefaults: ["AgentError", "StoreError"],
  SetAgentDefaultMode: ["AgentError", "InvalidConfigOption", "StoreError"],
  GetCheckerSettings: ["StoreError"],
  SetCheckerSettings: ["AgentError", "CheckerAgentChanged", "InvalidConfigOption", "StoreError"],
  RegisterProject: ["ProjectAlreadyRegistered", "NotGitRepository", "GitError", "StoreError"],
  ListProjects: ["StoreError"],
  RemoveProject: ["ProjectNotFound", "ProjectHasOpenSessions", "StoreError"],
  CreateSession: [
    "ProjectNotFound",
    "NotGitRepository",
    "InvalidConfigOption",
    ...start,
    "WorktreeError",
    "StoreError"
  ],
  ListSessions: ["ProjectNotFound", "StoreError"],
  GetSession: read,
  PromptSession: [...read, "SessionClosed"],
  CancelSession: [...read, "SessionClosed"],
  CloseSession: read,
  RenameSession: read,
  SetSessionConfig: [...read, "SessionClosed", "AgentError", "InvalidConfigOption"],
  ReadSessionUpdates: read,
  SessionUpdates: read,
  AnswerPermissionRequest: answer,
  ResolvePermissionRequest: answer,
  ListPendingPermissionRequests: read,
  ListPendingQuestionRequests: read,
  ResolveQuestionRequest: [
    "QuestionRequestNotFound",
    "QuestionAlreadyAnswered",
    "InvalidQuestionAnswer",
    "StoreError"
  ],
  SessionListUpdates: ["StoreError"],
  EnableWorkflow: workflow,
  DisableWorkflow: workflow,
  ChooseWorkflowVersion: workflow,
  ListWorkflowEnablements: ["StoreError"],
  ListSoloWorkflowExportPins: ["StoreError"],
  StartWorkflowRun: workflow,
  CancelWorkflowRun: workflow,
  SetForgeWriteToken: ["ForgeTokenRejected", "StoreError"],
  RemoveForgeWriteToken: ["StoreError"],
  ListForgeWriteTokens: [],
  GetWorkflowRun: workflow,
  ListWorkflowRuns: ["StoreError"],
  WorkflowRunUpdates: ["StoreError"],
  RemoveSessionWorktree: [
    ...read,
    "SessionNotClosed",
    "SessionHasNoWorktree",
    "WorktreeHasUncommittedChanges",
    "WorktreeError"
  ]
}

const requests = [...ClientManagerRpcs.requests.values()]
const rpcNamed = <Tag extends (typeof requests)[number]["_tag"]>(tag: Tag) => {
  const rpc = requests.find(
    (candidate): candidate is Extract<(typeof requests)[number], { readonly _tag: Tag }> =>
      candidate._tag === tag
  )
  assert.isDefined(rpc)
  return rpc
}

/**
 * What a client makes of a server's answer, when the two were built from
 * different versions of a call: the server encodes with its own, and the
 * client decodes with its own, as `RpcServer` and `RpcClient` do over JSON.
 */
const answered = <Server extends Rpc.Any, Client extends Rpc.Any>(
  server: Server,
  client: Client,
  value: unknown
) =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(Rpc.exitSchema(server)))(Exit.succeed(value)).pipe(
    Effect.map((encoded): unknown => JSON.parse(JSON.stringify(encoded))),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(Rpc.exitSchema(client)))),
    // The call's own outcome, once the client could read it.
    Effect.flatten
  )

describe("ClientManagerRpcs", () => {
  it("defines the complete group", () => {
    assert.deepStrictEqual(
      [...ClientManagerRpcs.requests.keys()].toSorted(),
      Object.keys(expectedErrors).toSorted()
    )
    for (const rpc of requests) {
      const schema =
        rpc._tag === "SessionUpdates" ||
        rpc._tag === "SessionListUpdates" ||
        rpc._tag === "WorkflowRunUpdates"
          ? rpc.successSchema.error
          : rpc.errorSchema
      assert.deepStrictEqual(
        errorNames(schema).toSorted(),
        expectedErrors[rpc._tag].toSorted(),
        rpc._tag
      )
    }
    assert.strictEqual(ClientManagerRpcs.requests.get("CloseSession")?.successSchema, Session)
    const streams = requests.filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema))
    assert.deepStrictEqual(
      streams.map((rpc) => rpc._tag),
      ["SessionUpdates", "SessionListUpdates", "WorkflowRunUpdates"]
    )
  })

  it.effect("round-trips a workflow step in the cursor feed", () =>
    assertRoundTrip(WorkflowRunUpdate, {
      cursor: 12,
      change: {
        type: "step",
        step: {
          runId: WorkflowRunId.make("manual:run"),
          stepId: "investigate",
          iteration: 1,
          type: "agent",
          state: "completed",
          sessionId,
          result: { ended: "completed", decisions: [], lastMessage: "Done." },
          startedAt: 1,
          endedAt: 2
        }
      }
    })
  )

  it.effect("reads later workflow triggers, step types and results", () =>
    Effect.gen(function* () {
      const runId = WorkflowRunId.make("manual:future")
      const step = {
        runId,
        stepId: "review",
        iteration: 0,
        type: "gate",
        state: "waiting",
        sessionId: null,
        startedAt: 1,
        endedAt: null
      }
      const decodeUpdate = Schema.decodeUnknownEffect(WorkflowRunUpdate)
      const later = yield* decodeUpdate({
        cursor: 1,
        change: {
          type: "step",
          step: {
            ...step,
            result: { approved: true }
          }
        }
      })
      assert.deepStrictEqual(later, {
        cursor: 1,
        change: {
          type: "step",
          step: {
            ...step,
            result: { type: "unknown", raw: { approved: true } }
          }
        }
      })
      yield* decodeUpdate({
        cursor: 2,
        change: {
          type: "step",
          step: {
            ...step,
            result: { ended: "timed_out", decisions: [], lastMessage: "" }
          }
        }
      })
      const run = {
        runId,
        enablementId: projectId,
        workflowId: projectId,
        projectId,
        workstreamId: projectId,
        workflowName: "Future",
        version: 1,
        trigger: { type: "schedule", interval: 30 },
        state: "waiting",
        currentStep: null,
        createdAt: 1,
        endedAt: null,
        reason: null
      }
      const decoded = yield* decodeUpdate({ cursor: 3, change: { type: "run", run } })
      assert.strictEqual(
        decoded.change.type === "run" && decoded.change.run.trigger.type,
        "unknown"
      )
    })
  )

  // Decision 0011: a newer Agent Manager never breaks an older client. These
  // are the calls as they were before they answered with a cursor.
  it.effect("answers a client from before the cursors with what it can still read", () =>
    Effect.gen(function* () {
      const older = Rpc.make("PromptSession", {
        success: Schema.Struct({ messageId: UserMessageId })
      })
      const sent = yield* answered(rpcNamed("PromptSession"), older, { messageId, cursor: 7 })
      assert.deepStrictEqual(sent, { messageId })

      const unchanged = { requestId, outcome: { outcome: "cancelled" } } as const
      const before = rpcNamed("AnswerPermissionRequest")
      yield* assertRoundTrip(before.payloadSchema, unchanged)
      assert.strictEqual(before.successSchema, Schema.Void)
      assert.isUndefined(yield* answered(before, before, undefined))
      for (const tag of ["CancelSession", "RemoveProject", "RemoveSessionWorktree"] as const) {
        assert.strictEqual(rpcNamed(tag).successSchema, Schema.Void, tag)
      }
    })
  )

  // The other way round is not promised, and does not work: the cursor is
  // required, so that no client needs a second way to confirm what it did. The
  // desktop app looks at the Agent Manager's version (`Health`) before it sends
  // anything, and starts a newer one in place of an older one.
  it.effect("cannot read a prompt's answer from an Agent Manager before the cursors", () =>
    Effect.gen(function* () {
      const older = Rpc.make("PromptSession", {
        success: Schema.Struct({ messageId: UserMessageId })
      })
      const error = yield* answered(older, rpcNamed("PromptSession"), { messageId }).pipe(
        Effect.flip
      )
      assert.strictEqual(error._tag, "SchemaError")
      assert.match(error.message, /Missing key\s+at \["value"\]\["cursor"\]/)
    })
  )

  // Why the call that answers with a cursor has a name of its own.
  it.effect("could not have added the cursor to a call that answered with nothing", () =>
    Effect.gen(function* () {
      const older = Rpc.make("ResolvePermissionRequest", { success: Schema.Void })
      const error = yield* answered(rpcNamed("ResolvePermissionRequest"), older, {
        cursor: 7
      }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SchemaError")
      assert.match(error.message, /Expected null\s+at \["value"\]/)
    })
  )

  it.effect("answers a permission request with the cursor of its resolution", () =>
    Effect.gen(function* () {
      const rpc = rpcNamed("ResolvePermissionRequest")
      assert.deepStrictEqual(
        rpc.payloadSchema.fields,
        rpcNamed("AnswerPermissionRequest").payloadSchema.fields
      )
      yield* assertRoundTrip(rpc.payloadSchema, {
        requestId,
        outcome: { outcome: "selected", optionId: "yes" }
      })
      yield* assertRoundTrip(rpc.successSchema, { cursor: 1 })
      for (const cursor of [0, 1.5, undefined]) yield* assertRejected(rpc.successSchema, { cursor })
    })
  )

  it.effect("renames a session to a name that can be stored", () =>
    Effect.gen(function* () {
      const rpc = rpcNamed("RenameSession")
      assert.strictEqual(rpc.successSchema, Session)
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, title: "A new name" })
      for (const title of ["", "\uD800", undefined]) {
        yield* assertRejected(rpc.payloadSchema, { sessionId, title })
      }
    })
  )

  it.effect("lists an agent's modes and models, and reads and sets its default mode", () =>
    Effect.gen(function* () {
      const options = rpcNamed("GetAgentOptions")
      assert.strictEqual(options.successSchema, AgentOptions)
      // An agent that this client has never heard of can be asked too.
      yield* assertRoundTrip(options.payloadSchema, { agent: "gemini" })

      const defaults = rpcNamed("GetAgentDefaults")
      const set = rpcNamed("SetAgentDefaultMode")
      assert.strictEqual(defaults.successSchema, AgentDefaults)
      assert.strictEqual(set.successSchema, AgentDefaults)
      yield* assertRoundTrip(defaults.payloadSchema, { agent: "codex" })
      yield* assertRoundTrip(set.payloadSchema, { agent: "codex", mode: "full-access" })
      yield* assertRejected(set.payloadSchema, { agent: "codex", mode: "" })
      yield* assertRejected(set.payloadSchema, { agent: "codex" })
    })
  )

  it.effect("reads the checker's settings and changes only what is given", () =>
    Effect.gen(function* () {
      const get = rpcNamed("GetCheckerSettings")
      const set = rpcNamed("SetCheckerSettings")
      assert.strictEqual(get.successSchema, CheckerSettings)
      assert.strictEqual(set.successSchema, CheckerSettings)
      yield* assertRoundTrip(get.payloadSchema, {})
      yield* assertRoundTrip(set.payloadSchema, { enabled: true })
      yield* assertRoundTrip(set.payloadSchema, { agent: null, model: null, rules: "" })
      yield* assertRoundTrip(set.payloadSchema, { agent: "codex", model: "gpt" })
      // A model with the agent it was chosen for; an older client omits it.
      yield* assertRoundTrip(set.payloadSchema, { model: "opus", expectedAgent: "claude" })
      yield* assertRoundTrip(CheckerAgentChanged, new CheckerAgentChanged({ agent: "codex" }))
      yield* assertRoundTrip(CheckerAgentChanged, new CheckerAgentChanged({}))
      yield* assertRejected(set.payloadSchema, { model: "" })
      yield* assertRejected(set.payloadSchema, { rules: "x".repeat(maxCheckerRulesLength + 1) })
      yield* assertRejected(set.payloadSchema, { rules: "half \uD800" })
      yield* assertRoundTrip(CheckerSettings, { enabled: false, rules: "" })
      yield* assertRoundTrip(CheckerSettings, {
        enabled: true,
        agent: "claude",
        model: "opus",
        rules: "Always show me new dependencies."
      })
    })
  )

  it.effect("streams the list of sessions from an optional cursor, with typed failures", () =>
    Effect.gen(function* () {
      const rpc = rpcNamed("SessionListUpdates")
      assert.strictEqual(rpc.successSchema.success, SessionListUpdate)
      yield* assertRoundTrip(rpc.payloadSchema, {})
      yield* assertRoundTrip(rpc.payloadSchema, { after: { storeId: "a1", revision: 0 } })
      yield* assertRejected(rpc.payloadSchema, { after: { storeId: "a1", revision: -1 } })
      yield* assertRejected(rpc.payloadSchema, { after: { revision: 3 } })
      yield* assertRejected(rpc.payloadSchema, { after: 3 })
      const error = yield* Schema.decodeEffect(rpc.successSchema.error)({
        _tag: "StoreError",
        message: "broken"
      })
      assert.strictEqual(error._tag, "StoreError")
    })
  )

  it.effect("streams envelopes after an optional non-negative cursor, with typed failures", () =>
    Effect.gen(function* () {
      const rpc = requests.find((candidate) => candidate._tag === "SessionUpdates")
      assert.isDefined(rpc)
      assert.strictEqual(rpc.successSchema.success, SessionUpdateEnvelope)
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId })
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, afterCursor: 0 })
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, afterCursor: 42 })
      yield* assertRejected(rpc.payloadSchema, { sessionId, afterCursor: -1 })
      yield* assertRejected(rpc.payloadSchema, { sessionId, afterCursor: 1.5 })
      const error = yield* Schema.decodeEffect(rpc.successSchema.error)({
        _tag: "SessionNotFound",
        sessionId
      })
      assert.strictEqual(error._tag, "SessionNotFound")
    })
  )

  it.effect("reads a bounded page with the head of the whole log", () =>
    Effect.gen(function* () {
      const rpc = requests.find((candidate) => candidate._tag === "ReadSessionUpdates")
      assert.isDefined(rpc)
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, limit: 1 })
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, afterCursor: 1, limit: 1 })
      for (const limit of [undefined, 0, -1, 1.5])
        yield* assertRejected(rpc.payloadSchema, { sessionId, limit })
      yield* assertRejected(rpc.payloadSchema, { sessionId, afterCursor: -1, limit: 1 })
      yield* assertRoundTrip(rpc.successSchema, { headCursor: 0, updates: [] })
      yield* assertRoundTrip(rpc.successSchema, {
        headCursor: 7,
        updates: [
          { cursor: 2, timestamp: 10, update: { sessionUpdate: "state_update", state: "idle" } }
        ]
      })
      yield* assertRejected(rpc.successSchema, { updates: [] })
    })
  )

  it.effect("registers absolute paths and lists removed projects only on request", () =>
    Effect.gen(function* () {
      const register = requests.find((candidate) => candidate._tag === "RegisterProject")
      const list = requests.find((candidate) => candidate._tag === "ListProjects")
      assert.isDefined(register)
      assert.isDefined(list)
      yield* assertRoundTrip(register.payloadSchema, { name: "repo", path: "/a repo" })
      for (const path of ["", ".", "~/repo", "repo", "file:///repo"]) {
        yield* assertRejected(register.payloadSchema, { name: "repo", path })
        yield* assertEncodeRejected(register.payloadSchema, { name: "repo", path })
      }
      yield* assertRoundTrip(list.payloadSchema, {})
      yield* assertRoundTrip(list.payloadSchema, { includeRemoved: true })
    })
  )

  it.effect("reports CLI and login status without exposing credentials", () =>
    Effect.gen(function* () {
      const rpc = requests.find((candidate) => candidate._tag === "GetAgentStatus")
      assert.isDefined(rpc)
      yield* assertRoundTrip(rpc.payloadSchema, { agent: "codex" })
      yield* assertRejected(rpc.payloadSchema, { agent: 1 })
      yield* assertRoundTrip(rpc.successSchema, {
        found: false,
        requiredVersion: "0.177.4",
        loggedIn: false
      })
      const installed = {
        found: true,
        path: "/bin/codex",
        version: "0.177.5",
        requiredVersion: "0.177.4",
        loggedIn: false
      } as const
      yield* assertRoundTrip(rpc.successSchema, installed)
      yield* assertRoundTrip(rpc.successSchema, { ...installed, loggedIn: true, plan: "pro" })
      yield* assertRejected(rpc.successSchema, {
        found: true,
        requiredVersion: "0.177.4",
        loggedIn: true
      })
      // Pinned, so that a field naming the account cannot be added unnoticed.
      assert.deepStrictEqual(
        rpc.successSchema.members.map((variant) => Object.keys(variant.fields).toSorted()),
        [
          ["found", "loggedIn", "requiredVersion"],
          ["found", "loggedIn", "path", "plan", "requiredVersion", "version"]
        ]
      )
    })
  )

  it.effect("creates sessions only on registered projects and supports shared checkouts", () =>
    Effect.gen(function* () {
      const rpc = requests.find((candidate) => candidate._tag === "CreateSession")
      assert.isDefined(rpc)
      yield* assertRoundTrip(rpc.payloadSchema, { projectId, agent: "claude" })
      yield* assertRoundTrip(rpc.payloadSchema, {
        projectId,
        agent: "codex",
        checkout: "shared",
        title: "Test",
        mode: "default",
        model: "default"
      })
      yield* assertRejected(rpc.payloadSchema, { path: "/repo", agent: "claude" })
      yield* assertRejected(rpc.payloadSchema, { projectId, agent: "claude", checkout: "bad" })
      const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
      const firstPrompt = {
        prompt: [{ type: "text", text: "Start here" }],
        idempotencyKey: "start-1",
        workstream: { type: "existing", workstreamId }
      } as const
      yield* assertRoundTrip(rpc.payloadSchema, { projectId, agent: "claude", firstPrompt })
      yield* assertRejected(rpc.payloadSchema, {
        projectId,
        agent: "claude",
        firstPrompt: { prompt: firstPrompt.prompt }
      })
      yield* assertRejected(rpc.payloadSchema, {
        projectId,
        agent: "claude",
        firstPrompt: { ...firstPrompt, workstream: { type: "existing" } }
      })
    })
  )

  it.effect(
    "validates prompt content, the optional idempotency key and the returned id and cursor",
    () =>
      Effect.gen(function* () {
        const rpc = requests.find((candidate) => candidate._tag === "PromptSession")
        assert.isDefined(rpc)
        const prompt = {
          sessionId,
          prompt: [{ type: "text", text: "test" }]
        } satisfies typeof rpc.payloadSchema.Type
        yield* assertRoundTrip(rpc.payloadSchema, prompt)
        yield* assertRoundTrip(rpc.payloadSchema, { ...prompt, idempotencyKey: "x".repeat(255) })
        yield* assertRejected(rpc.payloadSchema, { ...prompt, idempotencyKey: "x".repeat(256) })
        yield* assertRejected(rpc.payloadSchema, { ...prompt, idempotencyKey: "" })
        const empty = { type: "text", text: "" } as const
        for (const blocks of [[], [empty], [empty, empty]]) {
          yield* assertRejected(rpc.payloadSchema, { sessionId, prompt: blocks })
          yield* assertEncodeRejected(rpc.payloadSchema, { sessionId, prompt: blocks })
        }
        yield* assertRoundTrip(rpc.payloadSchema, {
          sessionId,
          prompt: [empty, { type: "resource_link", name: "file", uri: "/a file" }]
        })
        yield* assertRejected(rpc.payloadSchema, { sessionId, prompt: [{ type: "image" }] })
        yield* assertRoundTrip(rpc.successSchema, { messageId, cursor: 1 })
        yield* assertRejected(rpc.successSchema, { messageId: "agent-message", cursor: 1 })
        for (const cursor of [0, 1.5, undefined]) {
          yield* assertRejected(rpc.successSchema, { messageId, cursor })
        }
      })
  )
})
