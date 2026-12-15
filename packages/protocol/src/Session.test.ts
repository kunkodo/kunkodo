import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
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
  closed: false,
  config: { model: "default", mode: "default" },
  createdAt: 123,
  updatedAt: 456
}

describe("Projects and sessions", () => {
  it.effect("round-trips both agents, checkout modes and all session states", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(Project, project)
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
        closed: true,
        checkout: { type: "worktree", path: "/trees/1", branch: "kunkodo/1", removed: true }
      })
    })
  )

  it.effect("strips private driver ids when serializing a store row", () =>
    Effect.gen(function* () {
      const row = { ...session, driverSessionId: "private", threadId: "private" }
      const json = yield* Schema.encodeEffect(Schema.toCodecJson(Session))(row)
      assert.deepStrictEqual(json, session)
    })
  )

  it.effect("rejects incomplete or invalid metadata", () =>
    Effect.gen(function* () {
      yield* assertRejected(Project, { ...project, path: "" })
      yield* assertRejected(Project, { ...project, createdAt: -1 })
      yield* assertRejected(Session, {
        ...session,
        checkout: { type: "worktree", path: "/trees/1" }
      })
      yield* assertRejected(Session, { ...session, state: "done" })
      yield* assertRejected(Session, { ...session, agent: "other" })
      yield* assertRejected(Session, { ...session, config: { model: "default" } })
    })
  )
})
