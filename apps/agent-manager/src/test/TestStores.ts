// Test support for the stores: the real SQLite driver on a temporary data
// directory. Only the tests import this.
import { NodeServices } from "@effect/platform-node"
import type { Project, ProjectId, Session, SessionId } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, References } from "effect"
import { SqlClient, Statement } from "effect/sql"
import { AgentManagerConfig } from "../AgentManagerConfig.ts"
import { DatabaseLive } from "../Database.ts"
import { IdGenerator } from "../IdGenerator.ts"
import { ProjectStore } from "../ProjectStore.ts"
import { type NewSession, SessionStore } from "../SessionStore.ts"
import { StoresLive } from "../Stores.ts"
import { UpdateLog } from "../UpdateLog.ts"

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
    return AgentManagerConfig.of({ port: 0, allowedOrigins: [], dataDir: path.join(tmp, "data") })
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
      Layer.succeed(
        AgentManagerConfig,
        AgentManagerConfig.of({ port: 0, allowedOrigins: [], dataDir })
      )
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

/**
 * Makes SQLite refuse a kind of statement, such as "INSERT ON prompts", for
 * the rest of the test, or until `allow`. Only the refused statement is undone: what came
 * before it stays, unless a transaction around both rolls back.
 */
export const refuse = Effect.fn("refuse")(function* (event: string) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    CREATE TEMP TRIGGER refused BEFORE ${sql.literal(event)}
    BEGIN SELECT RAISE(ABORT, 'refused by the test'); END
  `
})

/** Ends what `refuse` started. */
export const allow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DROP TRIGGER refused`
})

/**
 * Runs `self`, and runs `other` just before `self`'s first statement that
 * contains `before`. If `other` has to wait, as it does for a transaction
 * that `self` has open, `self` goes on and `other` follows it.
 */
export const meanwhile = Effect.fn("meanwhile")(function* <A, E, R, A2, E2, R2>(
  self: Effect.Effect<A, E, R>,
  options: { readonly before: string; readonly other: Effect.Effect<A2, E2, R2> }
) {
  const reached = yield* Deferred.make<void>()
  const other = yield* Deferred.await(reached).pipe(
    Effect.andThen(options.other),
    Effect.forkChild({ startImmediately: true })
  )
  let fired = false
  const transformer: Statement.Transformer = (statement) =>
    Effect.gen(function* () {
      if (!fired && statement.compile()[0].includes(options.before)) {
        fired = true
        yield* Deferred.succeed(reached, undefined)
        for (let turn = 0; turn < 500 && other.pollUnsafe() === undefined; turn++) {
          yield* Effect.yieldNow
        }
      }
      return statement
    })
  const result = yield* self.pipe(Effect.provideService(Statement.CurrentTransformer, transformer))
  if (!fired) return yield* Effect.die(new Error(`No statement contained "${options.before}"`))
  return [result, yield* Fiber.join(other)] as const
})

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

/** Accepts a prompt on the session and returns its message id. */
export const seedPrompt = Effect.fn("seedPrompt")(function* (sessionId: SessionId, text: string) {
  const ids = yield* IdGenerator
  const log = yield* UpdateLog
  const messageId = yield* ids.userMessageId
  yield* log.appendUserMessage({ sessionId, messageId, content: [{ type: "text", text }] })
  return messageId
})
