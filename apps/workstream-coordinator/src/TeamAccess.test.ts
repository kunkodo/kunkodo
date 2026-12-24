import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { layerHttp, MachineChallengeRoute } from "@kunkodo/local-server"
import {
  accessKey,
  authorityOf,
  challengePath,
  challengeUrl,
  AccessChallenge,
  machineRefusedHeader,
  makeNonce,
  type MachineId,
  proveClient,
  subprotocolsWith
} from "@kunkodo/protocol"
import { Duration, Effect, FileSystem, Layer, Redacted, References } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer
} from "effect/http"
import { NetAddress } from "effect/net"
import { SqlClient } from "effect/sql"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { Access, coordinatorGuard } from "./TeamAccess.ts"
import { TeamStore } from "./TeamStore.ts"
import { dialects } from "./test/Dialects.ts"
import { storesOn } from "./test/TestStores.ts"

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

const TestConfig = Layer.effect(
  CoordinatorConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return CoordinatorConfig.of({
      port: 0,
      listenHost: "127.0.0.1",
      publicAddresses: [],
      allowedOrigins: [],
      dataDir: yield* fs.makeTempDirectoryScoped({ prefix: "kunkodo-team-access-" }),
      databaseUrl: undefined,
      engineerName: "Ada",
      forgePollInterval: Duration.minutes(1),
      forgeLoopbackOrigins: {}
    })
  })
)

/** A machine's requests to the guard, as its desktop makes them. */
const asMachine = Effect.fnUntraced(function* (machineId: MachineId, secret: string) {
  const http = yield* HttpClient.HttpClient
  const { address } = yield* HttpServer.HttpServer
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("It listens on a TCP port")
  const url = `ws://127.0.0.1:${address.port}/rpc/client`
  const clientNonce = yield* makeNonce
  const challenge = http.get(challengeUrl("workstream-coordinator", url, clientNonce, machineId))
  const key = yield* accessKey(Redacted.make(secret))
  return {
    challenge: Effect.map(challenge, ({ status, headers }) => ({
      status,
      refused: headers[machineRefusedHeader] === "1"
    })),
    /** The status of a request that proves the secret over a challenge asked for now. */
    prove: Effect.gen(function* () {
      const { nonce } = yield* Effect.flatMap(
        challenge,
        HttpClientResponse.schemaBodyJson(AccessChallenge)
      )
      const proof = yield* proveClient("workstream-coordinator", key, {
        authority: authorityOf(url),
        serverNonce: nonce
      })
      return Effect.map(
        http.post(`http://127.0.0.1:${address.port}${challengePath}`, {
          headers: { "sec-websocket-protocol": subprotocolsWith(nonce, proof).join(", ") }
        }),
        ({ status }) => status
      )
    })
  }
})

for (const [dialect, database] of dialects) {
  const Server = HttpRouter.serve(
    Layer.mergeAll(coordinatorGuard("Workstream Coordinator"), MachineChallengeRoute),
    { disableListenLog: true, disableLogger: true }
  ).pipe(
    Layer.provideMerge(Access),
    Layer.provideMerge(storesOn(database)),
    Layer.provideMerge(layerHttp("127.0.0.1", 0)),
    Layer.provideMerge(TestConfig),
    Layer.provideMerge([NodeServices.layer, FetchHttpClient.layer, CryptoLive])
  )
  layer(Server, { buildPerTest: true, excludeTestServices: true })(dialect, (it) => {
    it.effect("says that a machine was revoked only when the store could tell", () =>
      Effect.gen(function* () {
        const team = yield* TeamStore
        const sql = yield* SqlClient.SqlClient
        const { code } = yield* team.invite({ type: "local" }, "invite")
        const { machineId, secret } = yield* team.enroll({ code: code!, label: "Laptop" })
        const machine = yield* asMachine(machineId, secret)
        const open = { status: 200, refused: false }
        assert.deepStrictEqual(yield* machine.challenge, open)
        // Past the guard, where there is no such route.
        assert.strictEqual(yield* yield* machine.prove, 404)
        const waiting = yield* machine.prove

        // No read of the machine succeeds, as while the database is away.
        yield* sql`ALTER TABLE machines RENAME TO machines_away`
        assert.deepStrictEqual(yield* machine.challenge, { status: 503, refused: false })
        assert.strictEqual(yield* waiting, 503)
        yield* sql`ALTER TABLE machines_away RENAME TO machines`
        assert.deepStrictEqual(yield* machine.challenge, open)
        assert.strictEqual(yield* yield* machine.prove, 404)

        yield* team.revokeMachine({ type: "local" }, "revoke", machineId)
        assert.deepStrictEqual(yield* machine.challenge, { status: 401, refused: true })
      }).pipe(Effect.provideService(References.MinimumLogLevel, "None"))
    )
  })
}
