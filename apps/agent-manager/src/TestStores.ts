// Test support for the stores: the real SQLite driver on a temporary data
// directory. Only the tests import this.
import { NodeServices } from "@effect/platform-node"
import type { Project, ProjectId, Session } from "@kunkodo/protocol"
import { Effect, FileSystem, Layer, Path, References } from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { type NewSession, SessionStore } from "./SessionStore.ts"
import { StoresLive } from "./Stores.ts"

/**
 * A data directory that does not exist yet, inside a temporary directory
 * removed when the layer's scope closes.
 */
export const TestConfig = Layer.effect(
  AgentManagerConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const tmp = yield* fs.makeTempDirectoryScoped()
    return AgentManagerConfig.of({ port: 0, dataDir: path.join(tmp, "data") })
  })
)

const Stores = Layer.merge(StoresLive, IdGenerator.layer).pipe(Layer.provideMerge(DatabaseLive))

/** The migrated database, every store and the id generator, on a new data directory. */
export const TestStores = Stores.pipe(
  Layer.provideMerge(TestConfig),
  Layer.provideMerge(NodeServices.layer)
)

/**
 * The same, on a data directory the test names. Each call is a new layer, so
 * providing it twice in a row closes the database and opens it again.
 */
export const storesAt = (dataDir: string) =>
  Stores.pipe(
    Layer.provideMerge(
      Layer.succeed(AgentManagerConfig, AgentManagerConfig.of({ port: 0, dataDir }))
    ),
    Layer.provideMerge(NodeServices.layer)
  )

/** A data directory for `storesAt`, removed when the test ends. */
export const tempDataDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return path.join(yield* fs.makeTempDirectoryScoped(), "data")
})

/**
 * Runs the effects at once, as fibers that really interleave. A fiber
 * normally runs about two thousand steps before it lets another one in,
 * which is more than a whole store call takes, so calls started together
 * would run one after the other. A budget of one step makes every fiber
 * yield between any two steps, as it can under load.
 */
export const interleaved = <A, E, R>(effects: ReadonlyArray<Effect.Effect<A, E, R>>) =>
  Effect.all(effects, { concurrency: "unbounded" }).pipe(
    Effect.provideService(References.MaxOpsBeforeYield, 1)
  )

/** An error's tag and fields as a plain object, to compare with `deepStrictEqual`. */
export const errorFields = (error: object): Record<string, unknown> => ({ ...error })

/** Registers a project. */
export const seedProject = Effect.fn("seedProject")(function* (path: string = "/repos/kunkodo") {
  const ids = yield* IdGenerator
  const projects = yield* ProjectStore
  const project: Project = yield* projects.insert({
    id: yield* ids.projectId,
    name: "kunkodo",
    path
  })
  return project
})

/** Creates a session on a worktree checkout, with any fields overridden. */
export const seedSession = Effect.fn("seedSession")(function* (
  projectId: ProjectId,
  overrides?: Partial<Omit<NewSession, "id" | "projectId">>
) {
  const ids = yield* IdGenerator
  const sessions = yield* SessionStore
  const id = yield* ids.sessionId
  const session: Session = yield* sessions.create({
    id,
    projectId,
    agent: "claude",
    checkout: {
      type: "worktree",
      path: `/data/worktrees/${id}`,
      branch: `kunkodo/${id}`,
      removed: false
    },
    config: { model: "sonnet", mode: "default" },
    ...overrides
  })
  return session
})
