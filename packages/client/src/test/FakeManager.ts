import { ClientManagerRpcs, ProjectId, type SessionSummary, StoreError } from "@kunkodo/protocol"
import { Clock, Effect, Layer, ManagedRuntime, Stream } from "effect"
import { type Rpc, type RpcGroup, RpcTest } from "effect/rpc"
import { AgentManagerClient } from "../AgentManagerClient.ts"
import { clientFromRuntime } from "../Client.ts"
import type { Store, WrapCollection } from "../Feed.ts"
import { sessionId } from "./Updates.ts"

export const projectId = ProjectId.make("01960000-1111-7111-8111-111111111112")
export const summary: SessionSummary = {
  id: sessionId,
  projectId,
  agent: "codex",
  checkout: { type: "shared", path: "/src" },
  state: "idle",
  headCursor: 0,
  config: { mode: "default" },
  createdAt: 1,
  updatedAt: 1,
  pendingQuestions: 0,
  pendingPermissions: 0
}
export const offline = new StoreError({ message: "disconnected" })

export type ManagerHandlers = {
  [R in RpcGroup.Rpcs<typeof ClientManagerRpcs> as R["_tag"]]: Rpc.ToHandlerFn<R, never>
}
const unused = () => Effect.die("Unexpected RPC")

type Manager = typeof AgentManagerClient.Service
/** Client-side calls in place of the real ones, such as one whose reply is lost. */
type Intercept = (rpc: Manager) => Partial<Manager>

export const fakeLayer = Effect.fn("fakeLayer")(function* (
  handlers: Partial<ManagerHandlers> = {},
  intercept: Intercept = () => ({})
) {
  const layer = ClientManagerRpcs.toLayer({
    Health: unused,
    Shutdown: unused,
    RegisterProject: unused,
    ListProjects: unused,
    RemoveProject: unused,
    GetAgentStatus: unused,
    GetAgentOptions: unused,
    GetAgentDefaults: unused,
    SetAgentDefaultMode: unused,
    GetCheckerSettings: unused,
    SetCheckerSettings: unused,
    CreateSession: unused,
    ListSessions: unused,
    GetSession: () => Effect.succeed(summary),
    PromptSession: unused,
    CancelSession: unused,
    CloseSession: unused,
    RenameSession: unused,
    SetSessionConfig: unused,
    ReadSessionUpdates: unused,
    SessionUpdates: () => Stream.never,
    AnswerPermissionRequest: unused,
    ResolvePermissionRequest: unused,
    ListPendingPermissionRequests: unused,
    ResolveQuestionRequest: unused,
    ListPendingQuestionRequests: unused,
    SessionListUpdates: () => Stream.never,
    RemoveSessionWorktree: unused,
    EnableWorkflow: unused,
    DisableWorkflow: unused,
    ChooseWorkflowVersion: unused,
    ListWorkflowEnablements: unused,
    ListSoloWorkflowExportPins: unused,
    StartWorkflowRun: unused,
    CancelWorkflowRun: unused,
    SetForgeWriteToken: unused,
    RemoveForgeWriteToken: unused,
    ListForgeWriteTokens: unused,
    GetWorkflowRun: unused,
    ListWorkflowRuns: unused,
    WorkflowRunUpdates: () => Stream.never,
    ...handlers
  })
  const clock = yield* Clock.Clock
  return Layer.effect(
    AgentManagerClient,
    Effect.map(RpcTest.makeClient(ClientManagerRpcs), (rpc): Manager => ({
      ...rpc,
      ...intercept(rpc)
    }))
  ).pipe(Layer.provide(layer), Layer.merge(Layer.succeed(Clock.Clock, clock)))
})
export const fakeManager = Effect.fn("fakeManager")(function* (
  handlers: Partial<ManagerHandlers> = {},
  wrap?: WrapCollection,
  intercept?: Intercept,
  reconnect?: Store<number>
) {
  const runtime = ManagedRuntime.make(yield* fakeLayer(handlers, intercept))
  yield* Effect.addFinalizer(() => runtime.disposeEffect)
  const client = clientFromRuntime(runtime, wrap, reconnect)
  const session = client.session(sessionId)
  yield* Effect.addFinalizer(() => Effect.tryPromise(client.cleanup).pipe(Effect.orDie))
  return { runtime, client, session }
})

export const until = Effect.fnUntraced(function* (check: () => boolean) {
  for (let i = 0; i < 2000; i++) {
    if (check()) return
    yield* Effect.yieldNow
  }
  return yield* Effect.die("Condition did not become true after 2,000 yields")
})
