import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import {
  ClientManagerHealthRpcs,
  ClientManagerRpcs,
  ProjectId,
  SessionId,
  SessionUpdateEnvelope,
  UserMessageId
} from "./index.ts"

const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const projectId = ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")

describe("ClientManagerRpcs", () => {
  it("defines the complete group and keeps the temporary server subset explicit", () => {
    assert.deepStrictEqual([...ClientManagerHealthRpcs.requests.keys()], ["Health"])
    assert.deepStrictEqual(
      [...ClientManagerRpcs.requests.keys()].toSorted(),
      [
        "Health",
        "RegisterProject",
        "ListProjects",
        "RemoveProject",
        "CreateSession",
        "ListSessions",
        "GetSession",
        "PromptSession",
        "CancelSession",
        "CloseSession",
        "SetSessionConfig",
        "SessionUpdates",
        "AnswerPermissionRequest",
        "ListPendingPermissionRequests",
        "RemoveSessionWorktree"
      ].toSorted()
    )
    const streams = [...ClientManagerRpcs.requests.values()].filter((rpc) =>
      RpcSchema.isStreamSchema(rpc.successSchema)
    )
    assert.deepStrictEqual(
      streams.map((rpc) => rpc._tag),
      ["SessionUpdates"]
    )
  })

  it.effect("streams envelopes after an optional non-negative cursor, with typed failures", () =>
    Effect.gen(function* () {
      const rpc = [...ClientManagerRpcs.requests.values()].find(
        (candidate) => candidate._tag === "SessionUpdates"
      )
      assert.isDefined(rpc)
      assert.strictEqual(rpc.successSchema.success, SessionUpdateEnvelope)
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId })
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, after: 0 })
      yield* assertRoundTrip(rpc.payloadSchema, { sessionId, after: 42 })
      yield* assertRejected(rpc.payloadSchema, { sessionId, after: -1 })
      yield* assertRejected(rpc.payloadSchema, { sessionId, after: 1.5 })
      const error = yield* Schema.decodeEffect(rpc.successSchema.error)({
        _tag: "SessionNotFound",
        sessionId
      })
      assert.strictEqual(error._tag, "SessionNotFound")
    })
  )

  it.effect("creates sessions only on registered projects and supports shared checkouts", () =>
    Effect.gen(function* () {
      const rpc = [...ClientManagerRpcs.requests.values()].find(
        (candidate) => candidate._tag === "CreateSession"
      )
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
      const rpc = [...ClientManagerRpcs.requests.values()].find(
        (candidate) => candidate._tag === "PromptSession"
      )
      assert.isDefined(rpc)
      const prompt = {
        sessionId,
        prompt: [{ type: "text", text: "test" }]
      } satisfies typeof rpc.payloadSchema.Type
      yield* assertRoundTrip(rpc.payloadSchema, prompt)
      yield* assertRoundTrip(rpc.payloadSchema, { ...prompt, idempotencyKey: "x".repeat(255) })
      yield* assertRejected(rpc.payloadSchema, { ...prompt, idempotencyKey: "x".repeat(256) })
      yield* assertRejected(rpc.payloadSchema, { ...prompt, idempotencyKey: "" })
      yield* assertRejected(rpc.payloadSchema, { sessionId, prompt: [] })
      yield* assertRoundTrip(rpc.successSchema, {
        messageId: UserMessageId.make("01a27717-87aa-78f6-b04f-0728457e899e")
      })
      yield* assertRejected(rpc.successSchema, { messageId: "agent-message" })
    })
  )
})
