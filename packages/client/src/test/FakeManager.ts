import { ClientManagerRpcs, ProjectId, type SessionSummary, StoreError } from "@kunkodo/protocol"
import { Clock, Effect, Layer, ManagedRuntime, Stream } from "effect"
import { type Rpc, type RpcGroup, RpcTest } from "effect/rpc"
import { AgentManagerClient } from "../AgentManagerClient.ts"
import { clientFromRuntime } from "../Client.ts"
import type { WrapCollection } from "../Feed.ts"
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

type Handlers = {
  [R in RpcGroup.Rpcs<typeof ClientManagerRpcs> as R["_tag"]]: Rpc.ToHandlerFn<R, never>
}
const unused = () => Effect.die("Unexpected RPC")

export const fakeLayer = Effect.fn("fakeLayer")(function* (handlers: Partial<Handlers> = {}) {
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
  return Layer.effect(AgentManagerClient, RpcTest.makeClient(ClientManagerRpcs)).pipe(
    Layer.provide(layer),
    Layer.merge(Layer.succeed(Clock.Clock, clock))
  )
})
export const fakeManager = Effect.fn("fakeManager")(function* (
  handlers: Partial<Handlers> = {},
  wrap?: WrapCollection
) {
  const runtime = ManagedRuntime.make(yield* fakeLayer(handlers))
  yield* Effect.addFinalizer(() => runtime.disposeEffect)
  const client = clientFromRuntime(runtime, wrap)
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
