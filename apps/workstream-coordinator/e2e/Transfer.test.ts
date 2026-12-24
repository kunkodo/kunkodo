import { NodeFileSystem } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { CoordinatorClient, layerWebSocketProtocol, transferWorkstream } from "@kunkodo/client"
import { EnablementId, ManagerCoordinatorRpcs, SessionId } from "@kunkodo/protocol"
import { Context, Effect, Layer, Redacted } from "effect"
import { RpcClient } from "effect/rpc"
import { Socket } from "effect/socket"
import { randomUUID } from "node:crypto"
import { hasTestPostgres, makePostgresDatabase } from "../src/test/Dialects.ts"
import { workflowDefinition } from "../src/test/TestStores.ts"
import {
  CryptoLive,
  enrollAdmin,
  proofFor,
  start,
  tempRoot,
  tokenOf,
  urlOf
} from "./support/BuiltServer.ts"

const copy = (postgres: boolean) =>
  Effect.gen(function* () {
    const solo = yield* start(yield* tempRoot, "", { KUNKODO_ENGINEER_NAME: "Grace" })
    const database = postgres ? Redacted.value(yield* makePostgresDatabase) : undefined
    const team = yield* start(yield* tempRoot, "", {
      KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: "team.example",
      ...(database === undefined ? {} : { KUNKODO_COORDINATOR_DATABASE_URL: database })
    })
    const admin = yield* enrollAdmin(team)
    const teamToken = { machineId: admin.machineId, secret: Redacted.make(admin.secret) }
    const soloToken = yield* tokenOf(solo)
    const source = Context.get(
      yield* Layer.build(CoordinatorClient.layer({ url: urlOf(solo), token: soloToken })),
      CoordinatorClient
    )
    const destination = Context.get(
      yield* Layer.build(CoordinatorClient.layer({ url: urlOf(team), token: teamToken })),
      CoordinatorClient
    )
    const { workstream } = yield* source.CreateWorkstream({
      title: "Keep the history",
      idempotencyKey: "create"
    })
    const { entry } = yield* source.WriteEntry({
      workstreamId: workstream.id,
      entry: {
        type: "decision",
        choice: "Keep the record",
        rationale: "Before joining.",
        authority: "own-call",
        optionsRejected: "",
        supersedes: [],
        links: [],
        needsReview: false
      },
      idempotencyKey: "note"
    })
    const sessionId = SessionId.make("01a2a399-c3c7-7787-936f-2593fcbeb201")
    yield* source.AttachSession({
      sessionId,
      workstreamId: workstream.id,
      idempotencyKey: "attach"
    })

    const target = { type: "decision", decisionId: entry.id, workstreamId: workstream.id } as const
    yield* source.Subscribe({ sessionId, target, idempotencyKey: "follow" })

    const managerOn = (
      server: typeof solo,
      token: typeof soloToken,
      machine?: typeof admin.machineId
    ) =>
      layerWebSocketProtocol(
        urlOf(server, "/rpc/manager"),
        proofFor(server, token, "workstream-coordinator", machine).pipe(
          Effect.mapError(
            (cause) =>
              new Socket.SocketError({
                reason: new Socket.SocketOpenError({ kind: "Unknown", cause })
              })
          )
        )
      )
    const sourceProtocol = yield* Layer.build(managerOn(solo, soloToken))
    const manager = yield* RpcClient.make(ManagerCoordinatorRpcs).pipe(
      Effect.provide(sourceProtocol)
    )
    const { workflow, version } = yield* manager.WriteWorkflowVersion({
      session: { id: sessionId, turn: 1 },
      agent: "Claude",
      definition: workflowDefinition("Saved by hand", { type: "manual" }),
      idempotencyKey: "version"
    })
    yield* manager.ReportWorkflowExportPin({
      enablementId: EnablementId.make("01a2a399-c3c7-7787-936f-2593fcbeb202"),
      workflowId: workflow.id,
      workstreamId: workstream.id,
      version: version.version,
      operation: 1,
      active: true
    })
    yield* manager.UploadTranscript({
      sessionId,
      updates: [
        {
          cursor: 1,
          timestamp: 2,
          updateJson: '{"sessionUpdate":"notice","severity":"info","title":"First update"}',
          cut: 7
        }
      ]
    })

    const transferId = randomUUID()
    const receipt = yield* transferWorkstream(source, destination, workstream.id, transferId)
    assert.strictEqual(receipt.workstreamId, workstream.id)
    assert.deepEqual(receipt.sessions, [{ sessionId, follows: [target], events: 0 }])
    assert.deepEqual(receipt.workflows, [
      {
        sessionId,
        name: "Saved by hand",
        version: 1,
        enablements: 1
      }
    ])
    assert.deepEqual(
      (yield* destination.GetWorkstream({ workstreamId: workstream.id })).workstream,
      workstream
    )
    const { entries } = yield* destination.ListEntries({ workstreamId: workstream.id })
    const { members } = yield* destination.ListMembers({})
    assert.deepEqual(entries, [
      {
        ...entry,
        author: { ...entry.author, memberId: members[0]!.id }
      }
    ])
    assert.strictEqual(entries[0]?.author.name, "Grace")
    const transcript = yield* destination.ReadTranscript({ sessionId, limit: 16 })
    assert.deepInclude(transcript.updates[0]!, { cursor: 1, timestamp: 2, cut: 7 })
    assert.deepEqual(
      (yield* destination.GetWorkflow({ workflowId: workflow.id })).version.body,
      version.body
    )

    const teamProtocol = yield* Layer.build(managerOn(team, teamToken.secret, teamToken.machineId))
    const joinedManager = yield* RpcClient.make(ManagerCoordinatorRpcs).pipe(
      Effect.provide(teamProtocol)
    )
    assert.deepEqual((yield* joinedManager.ListTranscriptSessions({})).sessions, [
      { sessionId, headCursor: 1 }
    ])
    const again = yield* transferWorkstream(source, destination, workstream.id, transferId)
    assert.deepEqual(again, receipt)
    const duplicate = yield* transferWorkstream(
      source,
      destination,
      workstream.id,
      randomUUID()
    ).pipe(Effect.flip)
    assert.include(duplicate, { _tag: "WorkstreamTransferRefused", reason: "workstream_exists" })
  }).pipe(Effect.provide([NodeFileSystem.layer, CryptoLive]))

it.live("imports a whole solo workstream with its original ids and transcript", () => copy(false))
it.live.skipIf(!hasTestPostgres)("imports a solo workstream into a team on Postgres", () =>
  copy(true)
)
