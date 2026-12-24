import {
  AgentManagerClient,
  CoordinatorClient,
  type CoordinatorMoveOutcome,
  type JoinCoordinatorInput,
  type AccessSecret,
  coordinatorRpcUrl,
  rpcUrl,
  transferWorkstream
} from "@kunkodo/client"
import {
  machineCredentialPath,
  readMachineCredential,
  writeMachineCredential
} from "@kunkodo/data-directory"
import {
  AgentName,
  CoordinatorUrl,
  ManagerId,
  TeamAccessDenied,
  WorkstreamNotFound,
  WorkstreamTransferRefused,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, Option, Redacted, Schema, Semaphore } from "effect"
import { hostname } from "node:os"
import type { DesktopConfig } from "./DesktopConfig.ts"
import { type CoordinatorSettings, writeCoordinatorSettings } from "./CoordinatorSettings.ts"
import { enrollCoordinator, JoinCoordinatorFailed } from "./EnrollCoordinator.ts"
import type { CoordinatorSupervisor, Supervisor } from "./Supervisor.ts"

/** What a definite refusal says across IPC, or `undefined` for any other failure. */
const refusalOf = (
  error: unknown
): Extract<CoordinatorMoveOutcome<never>, { status: "refused" }> | undefined => {
  if (error instanceof JoinCoordinatorFailed)
    return error.reason === "unconfirmed" ? undefined : { status: "refused", reason: error.reason }
  if (error instanceof WorkstreamTransferRefused) {
    const { reason, workflowName, attachedTo } = error
    return {
      status: "refused",
      reason,
      ...(workflowName === undefined ? {} : { workflowName }),
      ...(attachedTo === undefined ? {} : { attachedTo })
    }
  }
  if (error instanceof TeamAccessDenied) return { status: "refused", reason: error.reason }
  if (error instanceof WorkstreamNotFound)
    return { status: "refused", reason: "workstream_not_found" }
  return undefined
}

/** Use plain data across IPC. Electron strips typed fields from rejected promises. */
export async function coordinatorMoveOutcome<A>(
  operation: Promise<A>,
  reading = false
): Promise<CoordinatorMoveOutcome<A>> {
  try {
    return { status: "done", value: await operation }
  } catch (error) {
    const refusal = refusalOf(error)
    if (refusal !== undefined) return refusal
    return reading ? { status: "refused", reason: "unavailable" } : { status: "unconfirmed" }
  }
}

const failed = (reason: "manager_unavailable" | "unavailable") =>
  new JoinCoordinatorFailed({ reason })

/**
 * For what the Agent Manager is asked before anything is sent to the team's
 * Coordinator. A call that dies there dies here too.
 */
const managerUnavailable = <A, E, R>(ask: Effect.Effect<A, E, R>) =>
  ask.pipe(
    Effect.mapError(() => failed("manager_unavailable")),
    Effect.catchDefect(() => Effect.fail(failed("manager_unavailable")))
  )

type ImportDestination = Parameters<typeof transferWorkstream>[1]

/**
 * Runs an import. Only `FinishWorkstreamImport` makes it on the team's
 * Coordinator, so what fails before that is asked, on any side, imported
 * nothing for certain. What fails after may have.
 */
export const untilFinished = <A, E, R>(
  run: (watched: (destination: ImportDestination) => ImportDestination) => Effect.Effect<A, E, R>
) =>
  Effect.suspend(() => {
    let asked = false
    return run((destination) => ({
      ImportWorkstreamPage: destination.ImportWorkstreamPage,
      CancelWorkstreamImport: destination.CancelWorkstreamImport,
      FinishWorkstreamImport: (input, options) => {
        asked = true
        return destination.FinishWorkstreamImport(input, options)
      }
    })).pipe(
      Effect.mapError((error) =>
        asked || refusalOf(error) !== undefined ? error : failed("unavailable")
      ),
      Effect.catchDefect((defect) =>
        asked ? Effect.die(defect) : Effect.fail(failed("unavailable"))
      )
    )
  })

const ownAddress = (address: string, port: number) => {
  const url = URL.parse(address)
  if (url === null || !["127.0.0.1", "[::1]", "localhost", "localhost."].includes(url.hostname))
    return false
  const defaultPort = url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80"
  return Number(url.port || defaultPort) === port
}

const withCoordinator = <A, E>(
  url: string,
  token: AccessSecret,
  use: (client: typeof CoordinatorClient.Service) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      CoordinatorClient.layer({ url: coordinatorRpcUrl(url), token })
    )
    return yield* use(Context.get(context, CoordinatorClient))
  }).pipe(Effect.scoped)

export const makeCoordinatorMove = Effect.fn("makeCoordinatorMove")(function* (
  config: typeof DesktopConfig.Service,
  manager: typeof Supervisor.Service,
  local: typeof CoordinatorSupervisor.Service,
  settings: () => CoordinatorSettings,
  switched: (settings: CoordinatorSettings) => void
) {
  const lock = yield* Semaphore.make(1)
  const managerLifecycle = yield* Semaphore.make(1)
  const localUrl = `http://127.0.0.1:${config.coordinatorPort}`

  const teamCredential = Effect.fn("CoordinatorMove.teamCredential")(function* (machineId: string) {
    const credential = yield* readMachineCredential(config.serviceDir)
    if (credential?.machineId !== machineId) {
      return yield* new JoinCoordinatorFailed({ reason: "selection_changed" })
    }
    return credential
  })

  const withManager = <A, E>(
    use: (client: typeof AgentManagerClient.Service) => Effect.Effect<A, E>
  ) =>
    Effect.gen(function* () {
      const token = yield* managerUnavailable(manager.token)
      const context = yield* Layer.build(
        AgentManagerClient.layer({ url: rpcUrl(config.url), token })
      )
      return yield* use(Context.get(context, AgentManagerClient))
    }).pipe(Effect.scoped)

  const agentManagerId = withManager((client) =>
    Effect.flatMap(client.ListWorkflowEnablements({}), ({ position }) =>
      Schema.decodeEffect(ManagerId)(position.storeId)
    )
  ).pipe(Effect.timeout("35 seconds"), managerUnavailable)

  const reconcileSoloPins = (
    source: typeof CoordinatorClient.Service,
    workstreamId: WorkstreamId
  ) =>
    withManager((client) =>
      Effect.gen(function* () {
        let after: number | undefined
        do {
          const page = yield* client
            .ListSoloWorkflowExportPins({
              workstreamId,
              ...(after === undefined ? {} : { after })
            })
            .pipe(managerUnavailable)
          if (page.pins.length !== 0)
            yield* source.RecordSoloWorkflowExportPins({ pins: page.pins })
          after = page.next
        } while (after !== undefined)
      })
    )

  const ensureStopped = Effect.fnUntraced(function* (
    service: Pick<typeof Supervisor.Service, "stop" | "status">
  ) {
    yield* service.stop
    if (service.status.getSnapshot().state !== "stopped") {
      return yield* new JoinCoordinatorFailed({ reason: "running_service" })
    }
  })

  const join = Effect.fn("CoordinatorMove.join")(
    function* ({ url: address, label, ...input }: JoinCoordinatorInput) {
      if (settings().type !== "local")
        return yield* new JoinCoordinatorFailed({ reason: "already_joined" })
      if (ownAddress(address, config.coordinatorPort))
        return yield* new JoinCoordinatorFailed({ reason: "own_address" })
      const url = yield* Schema.decodeEffect(CoordinatorUrl)(address).pipe(
        Effect.mapError(() => new JoinCoordinatorFailed({ reason: "invalid_address" }))
      )
      const managerId = yield* agentManagerId
      const machineLabel =
        label ?? Option.getOrElse(Schema.decodeOption(AgentName)(hostname()), () => "This machine")
      const credential = yield* enrollCoordinator(url, { ...input, managerId, label: machineLabel })

      yield* Effect.gen(function* () {
        yield* ensureStopped(manager)
        yield* ensureStopped(local)
        yield* writeMachineCredential(config.serviceDir, credential)
        const target = { type: "team", url, machineId: credential.machineId } as const
        yield* writeCoordinatorSettings(config.desktopDir, target)
        switched(target)
      }).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            local.start,
            Effect.andThen(
              manager.start,
              Effect.fail(
                new JoinCoordinatorFailed({
                  reason:
                    error instanceof JoinCoordinatorFailed ? "enrolled_running_service" : "settings"
                })
              )
            )
          )
        )
      )
      yield* manager.start
    },
    managerLifecycle.withPermit,
    lock.withPermit
  )

  const leave = Effect.fn("CoordinatorMove.leave")(
    function* () {
      if (settings().type === "local") return
      yield* ensureStopped(manager)
      const target = { type: "local" } as const
      yield* writeCoordinatorSettings(config.desktopDir, target).pipe(
        Effect.tapError(() => manager.start),
        Effect.mapError(() => new JoinCoordinatorFailed({ reason: "settings" }))
      )
      switched(target)
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(machineCredentialPath(config.serviceDir), { force: true }).pipe(
        // The local Agent Manager ignores this file. A later join replaces it.
        Effect.ignore({ log: true })
      )
      yield* local.start
      yield* manager.start
    },
    managerLifecycle.withPermit,
    lock.withPermit
  )

  const withSource = <A, E>(
    use: (client: typeof CoordinatorClient.Service) => Effect.Effect<A, E>
  ) =>
    Effect.gen(function* () {
      if (settings().type !== "team")
        return yield* new JoinCoordinatorFailed({ reason: "not_joined" })
      return yield* Effect.gen(function* () {
        yield* local.start
        return yield* withCoordinator(localUrl, yield* local.token, use)
      }).pipe(Effect.ensuring(local.stop))
    })

  const list = withSource((source) => source.ListWorkstreams({})).pipe(
    Effect.timeout("45 seconds"),
    lock.withPermit
  )
  const importFromLocal = Effect.fn("CoordinatorMove.import")(function* (
    workstreamId: WorkstreamId,
    transferId: string
  ) {
    return yield* untilFinished((watched) =>
      Effect.gen(function* () {
        const target = settings()
        if (target.type !== "team")
          return yield* new JoinCoordinatorFailed({ reason: "not_joined" })
        const credential = yield* teamCredential(target.machineId)
        return yield* withSource((source) =>
          Effect.andThen(
            reconcileSoloPins(source, workstreamId),
            withCoordinator(target.url, credential, (destination) =>
              transferWorkstream(source, watched(destination), workstreamId, transferId)
            )
          )
        )
      }).pipe(Effect.timeout("5 minutes"))
    )
  }, lock.withPermit)

  const token = Effect.fn("CoordinatorMove.token")(function* (url: string | undefined) {
    const target = settings()
    if (url !== undefined && url !== (target.type === "team" ? target.url : localUrl))
      return yield* new JoinCoordinatorFailed({ reason: "selection_changed" })
    const secret =
      target.type === "team" ? (yield* teamCredential(target.machineId)).secret : yield* local.token
    if (settings() !== target)
      return yield* new JoinCoordinatorFailed({ reason: "selection_changed" })
    return Redacted.value(secret)
  })

  return {
    join,
    leave,
    list,
    importFromLocal,
    token,
    startManager: managerLifecycle.withPermit(manager.start),
    stopManager: managerLifecycle.withPermit(manager.stop),
    startLocal: lock.withPermit(
      Effect.suspend(() => (settings().type === "local" ? local.start : Effect.void))
    )
  }
})
