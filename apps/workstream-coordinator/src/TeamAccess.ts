import { NodeHttpServerRequest } from "@effect/platform-node"
import { writePrivateFile } from "@kunkodo/data-directory"
import {
  ClientAccess,
  connectionGuard,
  listenAddress,
  machineUnavailable
} from "@kunkodo/local-server"
import { Enrollment, enrollmentPath, type MachineId } from "@kunkodo/protocol"
import { ByteSize, Effect, Layer } from "effect"
import {
  HttpIncomingMessage,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { MachineConnections } from "./MachineConnections.ts"
import { TeamStore } from "./TeamStore.ts"

/**
 * A machine's credential as `ClientAccess` asks for it. The store logs why a
 * read failed. Such a read grants no access, and does not say that the machine
 * was revoked either: its desktop would stop for good, and its engineer leave
 * the team.
 */
const credentialOf = (team: typeof TeamStore.Service, id: MachineId) =>
  team
    .credential(id)
    .pipe(Effect.catchTag("StoreError", () => Effect.succeed("unavailable" as const)))

export const Access = Layer.unwrap(
  Effect.gen(function* () {
    const { dataDir, engineerName, databaseUrl, listenHost, publicAddresses } =
      yield* CoordinatorConfig
    const team = yield* TeamStore
    const networked = listenHost !== listenAddress || publicAddresses.length > 0
    yield* team.initialize(
      engineerName,
      databaseUrl !== undefined || networked
        ? (code) => writePrivateFile(dataDir, "admin-code", code + "\n")
        : undefined
    )
    return ClientAccess.layer("workstream-coordinator", Effect.succeed(dataDir), {
      machineCredential: (id) => credentialOf(team, id)
    })
  })
)

export const coordinatorGuard = (serviceName: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { allowedOrigins, publicAddresses } = yield* CoordinatorConfig
      const team = yield* TeamStore
      const connections = yield* MachineConnections
      return connectionGuard(serviceName, allowedOrigins, [], {
        publicAddresses,
        track: (principal, request, app) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { socket } = NodeHttpServerRequest.toIncomingMessage(request)
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  connections.track(principal.machineId, () => {
                    socket.destroy()
                  })
                ),
                (remove) => Effect.sync(remove)
              )
              // Register before the final read. Either this read sees revocation or
              // the transaction's after-commit callback sees and closes the socket.
              const active = yield* credentialOf(team, principal.machineId)
              if (active === "unavailable") return machineUnavailable
              if (active?.memberId !== principal.memberId)
                return HttpServerResponse.empty({ status: 401 })
              return yield* app
            })
          )
      })
    })
  )

const noStore = { "cache-control": "no-store" }
const refused = HttpServerResponse.text("Enrolment refused.\n", { status: 401, headers: noStore })

export const EnrollmentRoute = Layer.unwrap(
  Effect.gen(function* () {
    const team = yield* TeamStore
    return HttpRouter.add(
      "POST",
      enrollmentPath,
      HttpServerRequest.schemaBodyJson(Enrollment).pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(4)),
        // Enrolment refusals leave no record of the attempt.
        HttpMiddleware.withLoggerDisabled,
        Effect.flatMap(team.enroll),
        Effect.map((credential) => HttpServerResponse.jsonUnsafe(credential, { headers: noStore })),
        Effect.catchTags({
          SchemaError: () => Effect.succeed(refused),
          HttpServerError: () => Effect.succeed(refused),
          EnrollmentRefused: () => Effect.succeed(refused),
          StoreError: () =>
            Effect.succeed(HttpServerResponse.empty({ status: 503, headers: noStore }))
        })
      )
    )
  })
)
