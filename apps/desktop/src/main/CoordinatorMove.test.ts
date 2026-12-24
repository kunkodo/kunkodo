import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { transferWorkstream } from "@kunkodo/client"
import { writeMachineCredential } from "@kunkodo/data-directory"
import { MachineId, WorkstreamId, WorkstreamTransferRefused } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, FileSystem, Redacted } from "effect"
import { coordinatorMoveOutcome, makeCoordinatorMove, untilFinished } from "./CoordinatorMove.ts"
import type { CoordinatorSettings } from "./CoordinatorSettings.ts"
import { DesktopConfig } from "./DesktopConfig.ts"
import { AgentManagerUnavailable, type Supervisor } from "./Supervisor.ts"

const config = Effect.provide(
  DesktopConfig,
  DesktopConfig.layer({ packaged: false, program: "test", bundledVersion: "1.0.0" })
)
const service: typeof Supervisor.Service = {
  start: Effect.void,
  stop: Effect.void,
  token: Effect.die("Unexpected token read"),
  status: { getSnapshot: () => ({ state: "stopped" }), subscribe: () => () => undefined }
}
const machineId = MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb201")
const team = { type: "team", url: "https://team.example", machineId } as const
const invite = { code: "abcdefghijklmnopqrstuv" }
/** What `Supervisor.token` answers for a service that cannot be started or used. */
const down: typeof Supervisor.Service = {
  ...service,
  token: Effect.fail(new AgentManagerUnavailable({ problem: "It did not start." }))
}
const notFetched: typeof fetch = () => Promise.reject(new Error("Nothing may be sent"))
const lost = () => Effect.fail(new AgentManagerUnavailable({ problem: "The line broke." }))
const workstreamId = WorkstreamId.make("01a2a399-c3c7-7787-936f-2593fcbeb203")
const transferId = "c6aa94ed-8eb3-43c4-9ddf-a2efbc44e5e3"
/** What the page is told of a move. */
const outcomeOf = <A, E>(move: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.promise(() =>
    coordinatorMoveOutcome(Effect.runPromise(Effect.provide(move, NodeServices.layer)))
  )
const selectionChanged = {
  reason: "selection_changed",
  message:
    "The selected Coordinator or its machine credential changed. Check the selected Coordinator and try again."
}

it.effect("distinguishes the local address, an invalid address and an existing team", () =>
  Effect.gen(function* () {
    const desktop = yield* config
    let selection: CoordinatorSettings = { type: "local" }
    const move = yield* makeCoordinatorMove(
      desktop,
      service,
      service,
      () => selection,
      () => {}
    )
    for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
      const error = yield* move
        .join({ ...invite, url: `http://${host}:${desktop.coordinatorPort}` })
        .pipe(Effect.flip)
      assert.include(error, { reason: "own_address" })
    }
    const invalid = yield* move.join({ ...invite, url: "http://team.example" }).pipe(Effect.flip)
    assert.include(invalid, { reason: "invalid_address" })
    selection = team
    const joined = yield* move.join({ ...invite, url: "https://other.example" }).pipe(Effect.flip)
    assert.include(joined, { reason: "already_joined" })
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("sends no code while the Agent Manager cannot be asked, and says so", () =>
  Effect.gen(function* () {
    let sent = 0
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = globalThis.fetch
        globalThis.fetch = (...request) => {
          sent++
          return notFetched(...request)
        }
        return before
      }),
      (before) =>
        Effect.sync(() => {
          globalThis.fetch = before
        })
    )
    const desktop = yield* config
    const moveWith = (manager: typeof Supervisor.Service) =>
      makeCoordinatorMove(
        desktop,
        manager,
        service,
        () => ({ type: "local" }),
        () => {}
      )
    // It fails, or dies as a call to a broken one can.
    for (const manager of [down, service]) {
      const move = yield* moveWith(manager)
      assert.deepStrictEqual(yield* outcomeOf(move.join({ ...invite, url: team.url })), {
        status: "refused",
        reason: "manager_unavailable"
      })
    }
    assert.strictEqual(sent, 0)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.live("says that nothing was imported while a service here cannot be reached", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const desktop = { ...(yield* config), serviceDir: yield* fs.makeTempDirectoryScoped() }
    yield* writeMachineCredential(desktop.serviceDir, { machineId, secret: "s".repeat(43) })
    const importWith = (manager: typeof Supervisor.Service, local: typeof Supervisor.Service) =>
      Effect.flatMap(
        makeCoordinatorMove(
          desktop,
          manager,
          local,
          () => team,
          () => {}
        ),
        (move) => outcomeOf(move.importFromLocal(workstreamId, transferId))
      )
    const running = { ...service, token: Effect.succeed(Redacted.make("t".repeat(43))) }
    assert.deepStrictEqual(yield* importWith(down, running), {
      status: "refused",
      reason: "manager_unavailable"
    })
    assert.deepStrictEqual(yield* importWith(running, down), {
      status: "refused",
      reason: "unavailable"
    })
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("knows that an import was not made until the request that makes it", () =>
  Effect.gen(function* () {
    const page = {
      header: {
        workstream: { id: workstreamId },
        changeLogId: "01a2a399-c3c7-7787-936f-2593fcbeb204",
        headCursor: 1,
        transcriptRevision: 0,
        pinRevision: 0
      },
      records: []
    }
    const importing = (answers: {
      readonly stage?: () => Effect.Effect<void, AgentManagerUnavailable>
      readonly finish: () => Effect.Effect<
        never,
        AgentManagerUnavailable | WorkstreamTransferRefused
      >
    }) => {
      const source = { ExportWorkstream: () => Effect.succeed(page) }
      const destination = {
        ImportWorkstreamPage: answers.stage ?? (() => Effect.void),
        CancelWorkstreamImport: () => Effect.void,
        FinishWorkstreamImport: answers.finish
      }
      type Transfer = Parameters<typeof transferWorkstream>
      return outcomeOf(
        untilFinished((watched) =>
          transferWorkstream(
            source as unknown as Transfer[0],
            watched(destination as unknown as Transfer[1]),
            workstreamId,
            transferId
          )
        )
      )
    }
    assert.deepStrictEqual(yield* importing({ stage: lost, finish: lost }), {
      status: "refused",
      reason: "unavailable"
    })
    assert.deepStrictEqual(yield* importing({ finish: lost }), { status: "unconfirmed" })
    const attached = { reason: "session_attached", attachedTo: "Release train" } as const
    assert.deepStrictEqual(
      yield* importing({ finish: () => Effect.fail(new WorkstreamTransferRefused(attached)) }),
      { status: "refused", ...attached }
    )
  })
)

it.live("answers token reads and manager control while an import source is starting", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const desktop = { ...(yield* config), serviceDir: yield* fs.makeTempDirectoryScoped() }
    const secret = "s".repeat(43)
    yield* writeMachineCredential(desktop.serviceDir, { machineId, secret })
    const starting = yield* Deferred.make<void>()
    let started = false
    const move = yield* makeCoordinatorMove(
      desktop,
      {
        ...service,
        start: Effect.sync(() => {
          started = true
        })
      },
      { ...service, start: Effect.andThen(Deferred.succeed(starting, undefined), Effect.never) },
      () => team,
      () => {}
    )
    const listing = yield* Effect.forkChild(move.list)
    yield* Deferred.await(starting)
    assert.strictEqual(yield* move.token(team.url).pipe(Effect.timeout("2 seconds")), secret)
    yield* move.startManager.pipe(Effect.timeout("2 seconds"))
    assert.isTrue(started)
    yield* Fiber.interrupt(listing)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("refuses listing and importing workstreams before joining a team", () =>
  Effect.gen(function* () {
    const desktop = yield* config
    const move = yield* makeCoordinatorMove(
      desktop,
      service,
      service,
      () => ({ type: "local" }),
      () => {}
    )
    const listed = yield* Effect.flip(move.list)
    const imported = yield* Effect.flip(move.importFromLocal(workstreamId, transferId))
    const expected = {
      reason: "not_joined",
      message: "Join a team Coordinator to bring over workstreams from this desktop."
    } as const
    assert.deepStrictEqual(
      [listed, imported].map((error) => ({
        reason: "reason" in error ? error.reason : undefined,
        message: error.message
      })),
      [expected, expected]
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("refuses a credential request for a stale address", () =>
  Effect.gen(function* () {
    const move = yield* makeCoordinatorMove(
      yield* config,
      service,
      service,
      () => team,
      () => {}
    )
    assert.include(yield* Effect.flip(move.token("https://other.example")), selectionChanged)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("refuses a credential request when the file no longer matches the selection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const desktop = { ...(yield* config), serviceDir: yield* fs.makeTempDirectoryScoped() }
    yield* writeMachineCredential(desktop.serviceDir, {
      machineId: MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb202"),
      secret: "s".repeat(43)
    })
    const move = yield* makeCoordinatorMove(
      desktop,
      service,
      service,
      () => team,
      () => {}
    )
    assert.include(yield* Effect.flip(move.token(team.url)), selectionChanged)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("discards a local credential read when the desktop selection changes", () =>
  Effect.gen(function* () {
    const desktop = yield* config
    const reading = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<Redacted.Redacted<string>>()
    let selection: CoordinatorSettings = { type: "local" }
    const move = yield* makeCoordinatorMove(
      desktop,
      service,
      {
        ...service,
        token: Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(answer))
      },
      () => selection,
      () => {}
    )
    const pending = yield* Effect.forkChild(Effect.flip(move.token(undefined)))
    yield* Deferred.await(reading)
    selection = team
    yield* Deferred.succeed(answer, Redacted.make("stale"))
    assert.include(yield* Fiber.join(pending), selectionChanged)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("keeps transfer refusal details and distinguishes a missing write reply", () =>
  Effect.gen(function* () {
    const refused = yield* Effect.promise(() =>
      coordinatorMoveOutcome(
        Promise.reject(
          new WorkstreamTransferRefused({
            reason: "workflow_version_conflict",
            workflowName: "Release"
          })
        )
      )
    )
    assert.deepStrictEqual(refused, {
      status: "refused",
      reason: "workflow_version_conflict",
      workflowName: "Release"
    })
    const missing = yield* Effect.promise(() =>
      coordinatorMoveOutcome(Promise.reject(new Error("lost")))
    )
    assert.deepStrictEqual(missing, { status: "unconfirmed" })
  })
)
