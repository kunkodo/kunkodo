import { NodeHttpServerRequest } from "@effect/platform-node"
import { writePrivateFile } from "@kunkodo/data-directory"
import { ClientAccess, connectionGuard, listenAddress } from "@kunkodo/local-server"
import { Enrollment, enrollmentPath } from "@kunkodo/protocol"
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
      machineCredential: (id) =>
        team.credential(id).pipe(
          Effect.catchTag(
            "StoreError",
            () =>
              // The store logged the cause class. A failed read cannot grant access.
              Effect.undefined
          )
        )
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
              // Remote manager requests need machine ownership checks, added in step 4.
              if (request.url.split("?", 1)[0] === "/rpc/manager") {
                return HttpServerResponse.empty({ status: 403 })
              }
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
              const active = yield* team
                .credential(principal.machineId)
                .pipe(Effect.catchTag("StoreError", () => Effect.undefined))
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
