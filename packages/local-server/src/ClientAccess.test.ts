import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { clientTokenPath, readClientToken } from "@kunkodo/data-directory"
import {
  accessKey,
  MachineId,
  makeNonce,
  MemberId,
  proveClient,
  verifyServer
} from "@kunkodo/protocol"
import { Effect, FileSystem, Layer, Redacted } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { type AccessOptions, ClientAccess } from "./ClientAccess.ts"
import { exclusiveSqlite } from "./ExclusiveSqlite.ts"

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

const token = Redacted.make("a-token_of-the-characters-that-one-is-made-of")
const authority = "127.0.0.1:7420"

/** The service for a known token, with the crypto that the tests prove with. */
const accessWith = (options?: AccessOptions) =>
  ClientAccess.layerWith("agent-manager", token, options).pipe(Layer.provideMerge(CryptoLive))

const tempDataDir = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "kunkodo-access-test-" }))
)

/** As the server builds it: after locking the database of a data directory. */
const accessAt = (dataDir: string) =>
  ClientAccess.layer("agent-manager", Effect.succeed(dataDir)).pipe(
    Layer.provide(exclusiveSqlite(join(dataDir, "access.sqlite"), "Agent Manager")),
    Layer.provideMerge(CryptoLive)
  )

/** Asks for a challenge as a client with a token does, and works out its proof. */
const prove = Effect.fnUntraced(function* (as: Redacted.Redacted<string> = token) {
  const access = yield* ClientAccess
  const clientNonce = yield* makeNonce
  const challenge = yield* access.challenge(authority, clientNonce)
  const key = yield* accessKey(as)
  const proof = yield* proveClient("agent-manager", key, {
    authority,
    serverNonce: challenge.nonce
  })
  return { clientNonce, challenge, key, presented: { nonce: challenge.nonce, proof } }
})

const admits = (presented: { readonly nonce: string; readonly proof: string }, at = authority) =>
  Effect.gen(function* () {
    const access = yield* ClientAccess
    return yield* access.admits(at, presented)
  })

describe("ClientAccess", () => {
  it.effect("proves the token to who asks, and admits who proves it back, once", () =>
    Effect.gen(function* () {
      const { clientNonce, challenge, key, presented } = yield* prove()
      const exchange = { authority, clientNonce, serverNonce: challenge.nonce }
      assert.isTrue(yield* verifyServer("agent-manager", key, exchange, challenge.proof))
      assert.strictEqual(yield* admits(presented), "admitted")
      assert.strictEqual(yield* admits(presented), "unknown")
    }).pipe(Effect.provide(accessWith()))
  )

  it.effect("admits no proof that is not the token's, and gives its nonce no second try", () =>
    Effect.gen(function* () {
      const foreign = yield* prove(Redacted.make("the-token-of-another-agent-manager_23456789"))
      assert.strictEqual(yield* admits(foreign.presented), "wrong")
      const { nonce } = foreign.presented
      const right = yield* proveClient("agent-manager", yield* accessKey(token), {
        authority,
        serverNonce: nonce
      })
      assert.strictEqual(yield* admits({ nonce, proof: right }), "unknown")

      // The server's own proof, and one for another address.
      const turned = yield* prove()
      const back = { nonce: turned.challenge.nonce, proof: turned.challenge.proof }
      assert.strictEqual(yield* admits(back), "wrong")
      const elsewhere = yield* prove()
      assert.strictEqual(yield* admits(elsewhere.presented, "127.0.0.1:7421"), "wrong")

      // A nonce that was never made here, with the right proof over it.
      const own = yield* makeNonce
      const proof = yield* proveClient("agent-manager", yield* accessKey(token), {
        authority,
        serverNonce: own
      })
      assert.strictEqual(yield* admits({ nonce: own, proof }), "unknown")
    }).pipe(Effect.provide(accessWith()))
  )

  it.effect("admits a proof for half a minute after its challenge, and not after", () =>
    Effect.gen(function* () {
      const [early, late] = [yield* prove(), yield* prove()]
      yield* TestClock.adjust("29999 millis")
      assert.strictEqual(yield* admits(early.presented), "admitted")
      yield* TestClock.adjust("1 millis")
      assert.strictEqual(yield* admits(late.presented), "unknown")
      // Nor ever after.
      yield* TestClock.adjust("1 hour")
      assert.strictEqual(yield* admits(late.presented), "unknown")
      assert.strictEqual(yield* admits((yield* prove()).presented), "admitted")
    }).pipe(Effect.provide(accessWith()))
  )

  it.effect("gives a proof no more time when the time of day is set back", () =>
    Effect.gen(function* () {
      const [waiting, later] = [yield* prove(), yield* prove()]
      yield* TestClock.adjust("20 seconds")
      // To long before the challenges were made.
      yield* TestClock.setTime(0)
      yield* TestClock.adjust("9 seconds")
      assert.strictEqual(yield* admits(waiting.presented), "admitted")
      yield* TestClock.adjust("1 second")
      assert.strictEqual(yield* admits(later.presented), "unknown")
    }).pipe(Effect.provide(accessWith()))
  )

  it.effect("keeps only so many challenges waiting, the newest ones", () =>
    Effect.gen(function* () {
      const flood = []
      for (let made = 0; made < 5; made++) flood.push(yield* prove())
      const answers = []
      for (const { presented } of flood) answers.push(yield* admits(presented))
      assert.deepStrictEqual(answers, ["unknown", "unknown", "admitted", "admitted", "admitted"])

      // Those that have run out make room by themselves.
      for (let made = 0; made < 3; made++) yield* prove()
      yield* TestClock.adjust("31 seconds")
      const waiting = [yield* prove(), yield* prove(), yield* prove()]
      for (const { presented } of waiting) {
        assert.strictEqual(yield* admits(presented), "admitted")
      }
    }).pipe(Effect.provide(accessWith({ capacity: 3 })))
  )

  it.effect("keeps the Coordinator off the Agent Manager 0.1 exchange, when asked for it", () =>
    Effect.gen(function* () {
      const access = yield* ClientAccess
      const key = yield* accessKey(token)
      const clientNonce = yield* makeNonce
      const challenge = yield* access.challenge(authority, clientNonce, true)
      const exchange = { authority, clientNonce, serverNonce: challenge.nonce }
      // It proves itself as the Coordinator, never with the unbound labels.
      assert.isTrue(yield* verifyServer("workstream-coordinator", key, exchange, challenge.proof))
      assert.isFalse(yield* verifyServer("legacy-agent-manager", key, exchange, challenge.proof))
      // And it takes no unbound client proof over that nonce.
      const legacy = yield* proveClient("legacy-agent-manager", key, {
        authority,
        serverNonce: challenge.nonce
      })
      assert.strictEqual(yield* admits({ nonce: challenge.nonce, proof: legacy }), "wrong")

      // Only its own, over a nonce it made the same way.
      const next = yield* access.challenge(authority, yield* makeNonce, true)
      const own = yield* proveClient("workstream-coordinator", key, {
        authority,
        serverNonce: next.nonce
      })
      assert.strictEqual(yield* admits({ nonce: next.nonce, proof: own }), "admitted")
    }).pipe(
      Effect.provide(
        ClientAccess.layerWith("workstream-coordinator", token).pipe(Layer.provideMerge(CryptoLive))
      )
    )
  )

  it.effect("goes by the token in the data directory's file, made at the first start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dataDir = yield* tempDataDir
      const first = yield* Effect.gen(function* () {
        const written = yield* readClientToken(dataDir)
        assert.strictEqual(yield* admits((yield* prove(written)).presented), "admitted")
        assert.strictEqual(yield* admits((yield* prove(token)).presented), "wrong")
        return written
      }).pipe(Effect.provide(accessAt(dataDir)))
      // For the user alone, like the directory, which the database is in too.
      assert.strictEqual((yield* fs.stat(clientTokenPath(dataDir))).mode & 0o777, 0o600)
      assert.strictEqual((yield* fs.stat(dataDir)).mode & 0o777, 0o700)

      // The next start takes the same one. What waited for a proof is gone.
      yield* Effect.gen(function* () {
        assert.strictEqual(Redacted.value(yield* readClientToken(dataDir)), Redacted.value(first))
        assert.strictEqual(yield* admits((yield* prove(first)).presented), "admitted")
      }).pipe(Effect.provide(accessAt(dataDir)))

      // Without the file, it makes another, and the old one opens nothing.
      yield* fs.remove(clientTokenPath(dataDir))
      yield* Effect.gen(function* () {
        const renewed = yield* readClientToken(dataDir)
        assert.notStrictEqual(Redacted.value(renewed), Redacted.value(first))
        assert.strictEqual(yield* admits((yield* prove(renewed)).presented), "admitted")
        assert.strictEqual(yield* admits((yield* prove(first)).presented), "wrong")
      }).pipe(Effect.provide(accessAt(dataDir)))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("forgets the challenges of the last run", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const before = yield* Effect.gen(function* () {
        return yield* prove(yield* readClientToken(dataDir))
      }).pipe(Effect.provide(accessAt(dataDir)))
      const answer = yield* admits(before.presented).pipe(Effect.provide(accessAt(dataDir)))
      assert.strictEqual(answer, "unknown")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("fails the start where the token's file cannot be used", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dataDir = yield* tempDataDir
      yield* fs.makeDirectory(clientTokenPath(dataDir), { recursive: true })
      const error = yield* Effect.void.pipe(Effect.provide(accessAt(dataDir)), Effect.flip)
      assert.strictEqual(error._tag, "ClientTokenError")
      assert.include(error.message, clientTokenPath(dataDir))
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

it.effect("authenticates the machine named on a live challenge, and no revoked or unread one", () =>
  Effect.gen(function* () {
    const machineId = MachineId.make("01a27717-87aa-78f6-b04f-0728457e899e")
    const memberId = MemberId.make("01a27717-87aa-78f6-b04f-0728457e899f")
    const secret = Redacted.make("a".repeat(43))
    let state: "active" | "revoked" | "unread" = "active"
    const access = ClientAccess.layerWith("workstream-coordinator", token, {
      machineCredential: (id) =>
        Effect.sync(() =>
          state === "unread"
            ? "unavailable"
            : state === "active" && id === machineId
              ? { memberId, secret }
              : undefined
        )
    })
    yield* Effect.gen(function* () {
      const server = yield* ClientAccess
      const key = yield* accessKey(secret)
      const clientNonce = yield* makeNonce
      const proof = Effect.gen(function* () {
        const challenge = yield* server.machineChallenge(authority, clientNonce, machineId)
        if (challenge === undefined || challenge === "unavailable")
          return yield* Effect.die("The machine is enrolled")
        const exchange = { authority, clientNonce, serverNonce: challenge.nonce }
        assert.isTrue(yield* verifyServer("workstream-coordinator", key, exchange, challenge.proof))
        return {
          nonce: challenge.nonce,
          proof: yield* proveClient("workstream-coordinator", key, exchange)
        }
      })
      assert.deepStrictEqual(yield* server.admits(authority, yield* proof), {
        type: "machine",
        machineId,
        memberId
      })
      // Its enrolment could not be read: neither let in nor called unknown.
      const unread = yield* proof
      state = "unread"
      assert.strictEqual(yield* server.admits(authority, unread), "unavailable")
      assert.strictEqual(
        yield* server.machineChallenge(authority, clientNonce, machineId),
        "unavailable"
      )
      state = "active"
      const waiting = yield* proof
      state = "revoked"
      assert.strictEqual(yield* server.admits(authority, waiting), "unknown")
      assert.isUndefined(yield* server.machineChallenge(authority, clientNonce, machineId))
    }).pipe(Effect.provide(access))
  }).pipe(Effect.provide(CryptoLive))
)
