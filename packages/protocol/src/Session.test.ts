import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import { ProjectId, SessionId } from "./Ids.ts"
import { Project, Session } from "./Session.ts"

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
      "checkout",
      "closedAt",
      "config",
      "createdAt",
      "headCursor",
      "id",
      "projectId",
      "state",
      "title",
      "updatedAt"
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
})
