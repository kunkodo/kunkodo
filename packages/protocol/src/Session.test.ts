import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { ProjectId, SessionId, WorkflowRunId, WorkstreamId } from "./Ids.ts"
import { AgentDefaults, AgentOptions, Project, Session } from "./Session.ts"

const project: Project = {
  id: ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671"),
  name: "Example",
  path: "/repo",
  createdAt: 123
}
const session: Session = {
  id: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
  projectId: project.id,
  agent: "claude",
  checkout: { type: "shared", path: project.path },
  state: "idle",
  headCursor: 0,
  config: { model: "default", mode: "default" },
  createdAt: 123,
  updatedAt: 456
}

describe("Projects and sessions", () => {
  it.effect("round-trips both agents, checkout modes and all session states", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(Project, project)
      yield* assertRoundTrip(Project, { ...project, removedAt: 789 })
      yield* assertRoundTrip(Session, { ...session, state: "paused", config: { mode: "default" } })
      yield* assertRoundTrip(Session, session)
      yield* assertRoundTrip(Session, { ...session, state: "requires_action" })
      const worktree: Session = {
        ...session,
        agent: "codex",
        title: "Review",
        state: "running",
        checkout: { type: "worktree", path: "/trees/1", branch: "kunkodo/1", removed: false }
      }
      yield* assertRoundTrip(Session, worktree)
      yield* assertRoundTrip(Session, {
        ...worktree,
        state: "idle",
        closedAt: 456,
        headCursor: 2,
        checkout: { type: "worktree", path: "/trees/1", branch: "kunkodo/1", removed: true }
      })
    })
  )

  it.effect("marks a checker session with the turn it checks", () =>
    Effect.gen(function* () {
      const checker = {
        turn: 1,
        reportingSessionId: session.id,
        workstreamId: WorkstreamId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0c")
      }
      yield* assertRoundTrip(Session, { ...session, checker })
      yield* assertRejected(Session, { ...session, checker: { ...checker, turn: 0 } })
      // An older client keeps the session, without the mark.
      const { checker: _checker, ...olderFields } = Session.fields
      const older = Schema.Struct(olderFields)
      const read = yield* Schema.decodeUnknownEffect(older)({ ...session, checker })
      assert.isFalse("checker" in read)
    })
  )

  it.effect("links a workflow session to a run step and remains readable by older clients", () =>
    Effect.gen(function* () {
      const workflow = { runId: WorkflowRunId.make("run:1"), stepId: "agent", iteration: 2 }
      yield* assertRoundTrip(Session, { ...session, workflow })
      const { workflow: _workflow, ...olderFields } = Session.fields
      const read = yield* Schema.decodeUnknownEffect(Schema.Struct(olderFields))({
        ...session,
        workflow
      })
      assert.deepStrictEqual(read, session)
    })
  )

  it.effect("rejects a name that UTF-8 cannot hold, and keeps one that it can", () =>
    Effect.gen(function* () {
      yield* assertRejected(Project, { ...project, name: "work\uD800" })
      yield* assertRejected(Session, { ...session, title: "work\uD800" })
      yield* assertRoundTrip(Session, { ...session, title: "work \u{1F680}" })
    })
  )

  it.effect("keeps a list readable when a newer version adds an agent or a checkout type", () =>
    Effect.gen(function* () {
      const future = { type: "container", path: "/trees/2", image: "node" }
      const list = [session, { ...session, agent: "gemini" }, { ...session, checkout: future }]
      const schema = Schema.Array(Session)
      const decoded = yield* Schema.decodeUnknownEffect(schema)(list)
      assert.deepStrictEqual(decoded[2]?.checkout, {
        type: "unknown",
        path: "/trees/2",
        raw: future
      })
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(schema)(decoded), list)
      yield* assertRejected(Session, { ...session, checkout: { type: "container" } })
      yield* assertRejected(Session, { ...session, checkout: { ...future, type: "unknown" } })
    })
  )

  it("exposes only public session fields, excluding driver ids", () => {
    assert.deepStrictEqual(Object.keys(Session.fields).toSorted(), [
      "agent",
      "checker",
      "checkout",
      "closedAt",
      "config",
      "createdAt",
      "headCursor",
      "id",
      "projectId",
      "state",
      "title",
      "updatedAt",
      "workflow"
    ])
  })

  it.effect("rejects incomplete or invalid metadata", () =>
    Effect.gen(function* () {
      yield* assertRejected(Project, { ...project, path: "" })
      yield* assertRejected(Project, { ...project, createdAt: -1 })
      yield* assertRejected(Session, {
        ...session,
        checkout: { type: "worktree", path: "/trees/1" }
      })
      yield* assertRejected(Session, { ...session, state: 1 })
      yield* assertRejected(Session, { ...session, headCursor: -1 })
      yield* assertEncodeRejected(Session, { ...session, closedAt: -1 })
      yield* assertEncodeRejected(Project, { ...project, removedAt: 0.5 })
      yield* assertRejected(Session, { ...session, agent: 1 })
      yield* assertRejected(Session, { ...session, config: { model: "default" } })
    })
  )

  it.effect("lists modes and models by ids that stay free strings", () =>
    Effect.gen(function* () {
      const options: AgentOptions = {
        modes: [
          { id: "default", name: "Ask", description: "Asks first.", loosens: false },
          { id: "a mode of next year", name: "New", loosens: true }
        ],
        models: [
          { id: "sonnet", name: "Sonnet", description: "For everyday work.", isDefault: true },
          {
            id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3",
            name: "Custom"
          }
        ],
        modelsFrom: "agent"
      }
      yield* assertRoundTrip(AgentOptions, options)
      // An agent that lists nothing, and a source from a newer version.
      yield* assertRoundTrip(AgentOptions, { modes: [], models: [], modelsFrom: "fallback" })
      yield* assertRoundTrip(AgentOptions, { ...options, modelsFrom: "cache" })
      const [mode] = options.modes
      // A client has to be able to tell which modes loosen permissions.
      yield* assertRejected(AgentOptions, { ...options, modes: [{ ...mode, loosens: undefined }] })
      yield* assertRejected(AgentOptions, { ...options, modes: [{ ...mode, id: "" }] })
      yield* assertRejected(AgentOptions, { ...options, models: [{ id: "sonnet" }] })

      yield* assertRoundTrip(AgentDefaults, { mode: "auto", standardMode: "default" })
      yield* assertRejected(AgentDefaults, { mode: "", standardMode: "default" })
      yield* assertRejected(AgentDefaults, { mode: "auto" })
    })
  )
})
