import { NodeFileSystem } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { layerWebSocketProtocol } from "@kunkodo/client"
import {
  challengePath,
  ClientCoordinatorRpcs,
  MachineCredential,
  ManagerId,
  machineParameter
} from "@kunkodo/protocol"
import { Effect, FileSystem, Redacted, Schema } from "effect"
import { RpcClient } from "effect/rpc"
import { Socket } from "effect/socket"
import { join } from "node:path"
import {
  type BuiltServer,
  CryptoLive,
  enroll,
  enrollAdmin,
  proofFor,
  requestTo,
  start,
  tempRoot,
  tokenOf,
  urlOf
} from "./support/BuiltServer.ts"

const decodeCredential = Schema.decodeEffect(Schema.fromJsonString(MachineCredential))

const rpcOn = (server: BuiltServer, proof: ReturnType<typeof proofFor>) =>
  layerWebSocketProtocol(
    urlOf(server),
    proof.pipe(
      Effect.mapError(
        (cause) =>
          new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) })
      )
    )
  )

const watchSocket = Effect.fn("watchSocket")(function* (
  url: string,
  offered: ReadonlyArray<string>
) {
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => new WebSocket(url, [...offered])),
    (connection) => Effect.sync(() => connection.close())
  )
  const closed = new Promise<void>((resolve) =>
    socket.addEventListener("close", () => resolve(), { once: true })
  )
  yield* Effect.tryPromise(
    () =>
      new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true })
        socket.addEventListener("error", reject, { once: true })
      })
  )
  return { closed: Effect.promise(() => closed) }
})

it.live("enrols machines, attributes client writes, and closes revoked connections", () =>
  Effect.gen(function* () {
    const server = yield* start(yield* tempRoot, "", {
      KUNKODO_COORDINATOR_LISTEN_HOST: "127.0.0.1",
      KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: "team.example,other-team.example"
    })
    const fs = yield* FileSystem.FileSystem
    const file = join(server.directory, "admin-code")
    assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600)
    const bootstrapCode = (yield* fs.readFileString(file)).trim()
    const admin = yield* enrollAdmin(server)
    const adminSecret = Redacted.make(admin.secret)

    const used = yield* enroll(server, { code: bootstrapCode, label: "Another" })
    const unknown = yield* enroll(server, { code: "x".repeat(22), label: "Wrong" })
    assert.deepStrictEqual(used, unknown)
    assert.strictEqual(used.status, 401)

    const publicProof = yield* proofFor(
      server,
      adminSecret,
      "workstream-coordinator",
      admin.machineId,
      "team.example"
    )
    assert.strictEqual(
      (yield* requestTo(server, publicProof, { host: "team.example" })).status,
      101
    )
    const bound = yield* proofFor(
      server,
      adminSecret,
      "workstream-coordinator",
      admin.machineId,
      "team.example"
    )
    assert.strictEqual(
      (yield* requestTo(server, bound, { host: "other-team.example" })).status,
      401
    )
    assert.strictEqual(
      (yield* requestTo(server, undefined, { host: "unlisted.example" }, "/")).status,
      403
    )

    const proof = () => proofFor(server, adminSecret, "workstream-coordinator", admin.machineId)
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ClientCoordinatorRpcs)
      const shutdown = yield* client.Shutdown().pipe(Effect.flip)
      assert.include(shutdown, { _tag: "TeamAccessDenied", reason: "local_required" })
      const { members, machines } = yield* client.ListMembers({})
      assert.include(members[0], { name: "Ada", role: "admin" })
      assert.strictEqual(machines[0]?.id, admin.machineId)
      const { code } = yield* client.Invite({ name: "Grace", idempotencyKey: "invite" })
      const managerId = ManagerId.make("teammates-manager")
      const enrolled = yield* enroll(server, {
        code: code ?? "",
        label: "Grace's laptop",
        managerId
      })
      assert.strictEqual(enrolled.status, 200)
      const teammate = yield* decodeCredential(enrolled.text)
      const secret = Redacted.make(teammate.secret)
      const offer = () => proofFor(server, secret, "workstream-coordinator", teammate.machineId)
      const { workstream } = yield* client.CreateWorkstream({
        title: "Ada's",
        idempotencyKey: "same"
      })
      const work = yield* Effect.gen(function* () {
        const remote = yield* RpcClient.make(ClientCoordinatorRpcs)
        const denied = yield* remote
          .Invite({ name: "Other", idempotencyKey: "invite" })
          .pipe(Effect.flip)
        assert.include(denied, { _tag: "TeamAccessDenied", reason: "admin_required" })
        const { member } = yield* remote.RenameSelf({
          name: "Grace Hopper",
          idempotencyKey: "rename"
        })
        const { workstream: other } = yield* remote.CreateWorkstream({
          title: "Grace's",
          idempotencyKey: "same"
        })
        assert.notStrictEqual(other.id, workstream.id)
        const { entry } = yield* remote.WriteEntry({
          workstreamId: other.id,
          entry: { type: "note", text: "From Grace" },
          idempotencyKey: "note"
        })
        assert.deepStrictEqual(entry.author, {
          type: "person",
          name: "Grace Hopper",
          memberId: member.id
        })
        return other
      }).pipe(Effect.provide(rpcOn(server, offer())))
      const active = yield* watchSocket(urlOf(server), yield* offer())
      const pending = yield* offer()
      const { machine } = yield* client.RevokeMachine({
        machineId: teammate.machineId,
        idempotencyKey: "revoke"
      })
      assert.strictEqual(machine.managerId, managerId)
      assert.isDefined(machine.revoked)
      yield* active.closed.pipe(Effect.timeout("5 seconds"))
      const challenge = `${challengePath}?client=${"a".repeat(43)}&${machineParameter}=${teammate.machineId}`
      assert.strictEqual((yield* requestTo(server, undefined, {}, challenge)).status, 401)
      assert.strictEqual((yield* requestTo(server, pending)).status, 401)
      assert.deepStrictEqual(
        (yield* client.GetWorkstream({ workstreamId: work.id })).workstream,
        work
      )
    }).pipe(Effect.provide(rpcOn(server, proof())), Effect.scoped)

    // A local client can still stop a Coordinator that has enrolled machines.
    const localToken = yield* tokenOf(server)
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ClientCoordinatorRpcs)
      yield* Effect.result(client.Shutdown())
    }).pipe(Effect.provide(rpcOn(server, proofFor(server, localToken))), Effect.scoped)
    assert.deepStrictEqual(yield* server.exited, { code: 0, signal: null })
  }).pipe(Effect.provide([CryptoLive, NodeFileSystem.layer]))
)
