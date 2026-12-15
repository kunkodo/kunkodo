import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import {
  ClientManagerHealthRpcs,
  ClientManagerRpcs,
  ProjectId,
  Session,
  SessionId,
  SessionUpdateEnvelope,
  UserMessageId
} from "./index.ts"

const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const projectId = ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")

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
const expectedErrors = {
  Health: [],
  GetAgentStatus: ["AgentError"],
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
  PromptSession: [...read, "SessionClosed", ...start],
  CancelSession: [...read, "SessionClosed", "AgentError"],
  CloseSession: [...read, "AgentError"],
  SetSessionConfig: [...read, "SessionClosed", ...start, "InvalidConfigOption"],
  ReadSessionUpdates: read,
  SessionUpdates: read,
  AnswerPermissionRequest: [
    "PermissionRequestNotFound",
    "PermissionAlreadyAnswered",
    "InvalidPermissionOption",
    "AgentError",
    "StoreError"
  ],
  ListPendingPermissionRequests: read,
  RemoveSessionWorktree: [
    ...read,
    "SessionNotClosed",
    "SessionHasNoWorktree",
    "WorktreeHasUncommittedChanges",
    "WorktreeError"
  ]
}

const requests = [...ClientManagerRpcs.requests.values()]

describe("ClientManagerRpcs", () => {
  it("defines the complete group and keeps the temporary server subset explicit", () => {
    assert.deepStrictEqual([...ClientManagerHealthRpcs.requests.keys()], ["Health"])
    assert.deepStrictEqual(
      [...ClientManagerRpcs.requests.keys()].toSorted(),
      Object.keys(expectedErrors).toSorted()
    )
    for (const rpc of requests) {
      const schema = rpc._tag === "SessionUpdates" ? rpc.successSchema.error : rpc.errorSchema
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
      ["SessionUpdates"]
    )
  })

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
      yield* assertRejected(rpc.payloadSchema, { agent: "other" })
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
    })
  )

  it.effect("validates prompt content, the optional idempotency key and the returned user id", () =>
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
      yield* assertRoundTrip(rpc.successSchema, {
        messageId: UserMessageId.make("01a27717-87aa-78f6-b04f-0728457e899e")
      })
      yield* assertRejected(rpc.successSchema, { messageId: "agent-message" })
    })
  )
})
