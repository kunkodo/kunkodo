// What a test of the built server has to itself: a folder, a repository, a fake
// Codex, and an Agent Manager and a Coordinator that only it uses.
import { NodeFileSystem } from "@effect/platform-node"
import { assert } from "@effect/vitest"
import { writeMachineCredential } from "@kunkodo/data-directory"
import type { MachineCredential, SessionUpdateEnvelope } from "@kunkodo/protocol"
import { Effect, type Scope } from "effect"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isolatedGit } from "../../src/test/TestGit.ts"
import {
  endingAllIn,
  isEnd,
  isRequest,
  makeRepository,
  makeServers,
  somePort,
  temporaryFolder,
  until
} from "./BuiltServer.ts"
import { offline } from "./Environment.ts"
import { installFakeCodex } from "./FakeCodexHome.ts"

/** What a test has to itself. */
export interface Place {
  readonly folder: string
  readonly repository: ReturnType<typeof makeRepository>
  readonly codex: ReturnType<typeof installFakeCodex>
  readonly start: ReturnType<typeof makeServers>["start"]
  /** On a port that the test names: the one that a client still tries. */
  readonly startOn: ReturnType<typeof makeServers>["startOn"]
  readonly startCoordinator: ReturnType<typeof makeServers>["start"]
  /**
   * The Agent Manager of another machine, with a data directory of its own,
   * where it has the credential it was enrolled with, on the same Coordinator.
   */
  readonly startOnMachine: (
    machine: string,
    credential: MachineCredential
  ) => ReturnType<typeof makeServers>["start"]
  /** What its servers have logged. */
  readonly log: () => string
}

/**
 * Runs a test in a place of its own, and ends all that works there. It fails
 * when the fake Codex was asked for what the driver must not do, and prints the
 * servers' logs when it fails.
 */
export const inPlace = Effect.fn("inPlace")(function* <E>(
  name: string,
  test: (place: Place) => Effect.Effect<void, E, Scope.Scope>,
  settings: {
    /** For both services. */
    readonly environment?: NodeJS.ProcessEnv
    readonly coordinatorEnvironment?: NodeJS.ProcessEnv
  } = {}
) {
  const folder = yield* temporaryFolder(tmpdir())
  // All of it is the test's own.
  yield* endingAllIn(folder)
  const [home, temp] = [join(folder, "home"), join(folder, "tmp")]
  mkdirSync(home)
  mkdirSync(temp)
  const codex = installFakeCodex(folder)
  // Nothing of the engineer's but PATH, which has git.
  const coordinatorPort = somePort()
  const environment = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: temp,
    KUNKODO_CLAUDE_PATH: join(folder, "no claude"),
    ...codex.environment,
    ...isolatedGit,
    ...offline,
    KUNKODO_COORDINATOR_PORT: String(coordinatorPort),
    ...settings.environment
  }
  const { start, startOn, log } = makeServers(folder, environment)
  const coordinator = makeServers(
    folder,
    { ...environment, ...settings.coordinatorEnvironment },
    "workstream-coordinator"
  )
  const startCoordinator = coordinator.startOn(coordinatorPort)
  const startOnMachine = Effect.fnUntraced(function* (
    machine: string,
    credential: MachineCredential
  ) {
    const own = join(folder, machine)
    yield* writeMachineCredential(join(own, "data", "agent-manager"), credential).pipe(
      Effect.provide(NodeFileSystem.layer),
      Effect.orDie
    )
    return yield* makeServers(own, {
      ...environment,
      KUNKODO_COORDINATOR_URL: `http://127.0.0.1:${coordinatorPort}`,
      // Not where it looks once it has joined one.
      KUNKODO_COORDINATOR_PORT: "9"
    }).start
  })
  const repository = makeRepository(join(folder, "my project"))
  const forbidden = () =>
    codex.journal().flatMap((entry) => (entry.event === "forbidden" ? [entry.what] : []))
  // At once: the driver copes with a refusal, or tries again for long.
  const refused = until(() => forbidden().length > 0).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.die(new Error(`Forbidden by the fake Codex: ${forbidden().join(", ")}`))
      )
    )
  )
  yield* Effect.raceFirst(
    test({ folder, repository, codex, start, startOn, startCoordinator, startOnMachine, log }),
    refused
  ).pipe(
    Effect.tap(() => Effect.sync(() => assert.deepStrictEqual(forbidden(), []))),
    Effect.onError(() =>
      Effect.sync(() => {
        console.error(`The log of the servers in "${name}":\n${log()}`)
        const coordinatorLog = coordinator.log()
        if (coordinatorLog !== "") console.error(coordinatorLog)
      })
    )
  )
})

export const isRequestOrEnd = (entry: SessionUpdateEnvelope) => isRequest(entry) || isEnd(entry)
