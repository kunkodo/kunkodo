import { ForgeWriteTokens } from "./ForgeWriteTokens.ts"
import { WorkflowManager } from "./WorkflowManager.ts"
import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { ClientManagerRpcs, GitError } from "@kunkodo/protocol"
import { Effect } from "effect"
import packageJson from "../package.json" with { type: "json" }
import { Checker } from "./Checker.ts"
import { explainGitError } from "./GitFailure.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { Repositories } from "./Repositories.ts"
import { SessionManager } from "./SessionManager.ts"

/** The most updates one `ReadSessionUpdates` returns. The client asks again. */
export const maxPageSize = 1000

/** `ClientManagerRpcs` as this server runs it. Clients see no difference. */
export const ServerRpcs = ClientManagerRpcs.middleware(HideDefects)

/**
 * Handlers for the client ↔ Agent Manager RPC group. The work is done by the
 * services, whose errors are already the protocol's, except for git's.
 */
export const RpcHandlersLive = ServerRpcs.toLayer(
  Effect.gen(function* () {
    const ids = yield* IdGenerator
    const manager = yield* SessionManager
    const projects = yield* ProjectStore
    const repositories = yield* Repositories
    const shutdown = yield* Shutdown
    const checker = yield* Checker
    const workflows = yield* WorkflowManager
    const writeTokens = yield* ForgeWriteTokens

    const registerProject = Effect.fn("RegisterProject")(function* (name: string, given: string) {
      const gitFailed = (error: Parameters<typeof explainGitError>[0]) =>
        explainGitError(error, given).pipe(
          Effect.flatMap((message) => Effect.fail(new GitError({ message })))
        )
      const { path } = yield* repositories.resolve(given).pipe(
        Effect.catchTags({
          RepositoryHasNoWorkingTree: ({ message }) => Effect.fail(new GitError({ message })),
          GitNotInstalled: gitFailed,
          GitCommandFailed: gitFailed
        })
      )
      return yield* projects.insert({ id: yield* ids.projectId, name, path })
    })

    return ServerRpcs.of({
      Health: () => Effect.succeed({ status: "ok", version: packageJson.version }),
      Shutdown: () => Effect.as(shutdown.request, {}),

      RegisterProject: ({ name, path }) => registerProject(name, path),
      ListProjects: (options) => projects.list(options),
      RemoveProject: ({ projectId }) => projects.remove(projectId),

      GetAgentStatus: ({ agent }) => manager.agentStatus(agent),
      GetAgentOptions: ({ agent }) => manager.agentOptions(agent),
      GetAgentDefaults: ({ agent }) => manager.agentDefaults(agent),
      SetAgentDefaultMode: ({ agent, mode }) => manager.setAgentDefaultMode(agent, mode),
      GetCheckerSettings: () => checker.settings,
      SetCheckerSettings: (change) => checker.setSettings(change),
      EnableWorkflow: (input) =>
        Effect.flatMap(workflows.enable(input), ({ id }) => workflows.enablementAnswer(id)),
      DisableWorkflow: ({ enablementId }) =>
        Effect.andThen(workflows.disable(enablementId), workflows.enablementAnswer(enablementId)),
      ChooseWorkflowVersion: (input) =>
        Effect.andThen(
          workflows.chooseVersion(input),
          workflows.enablementAnswer(input.enablementId)
        ),
      ListSoloWorkflowExportPins: (input) => workflows.listSoloPins(input),
      ListWorkflowEnablements: (input) => workflows.enablements(input),
      StartWorkflowRun: ({ enablementId, idempotencyKey }) =>
        Effect.flatMap(workflows.manualStart(enablementId, idempotencyKey), ({ runId }) =>
          workflows.answer(runId)
        ),
      CancelWorkflowRun: ({ runId }) =>
        Effect.andThen(workflows.cancel(runId), workflows.answer(runId)),
      SetForgeWriteToken: (input) => writeTokens.set(input),
      RemoveForgeWriteToken: (key) => Effect.as(writeTokens.remove(key), {}),
      ListForgeWriteTokens: () => Effect.map(writeTokens.list, (accounts) => ({ accounts })),
      GetWorkflowRun: ({ runId, afterStepCursor }) => workflows.read(runId, afterStepCursor),
      ListWorkflowRuns: ({ after }) => workflows.list(after),
      WorkflowRunUpdates: ({ after }) => workflows.updates(after),
      CreateSession: (options) => manager.create(options),
      ListSessions: (options) => manager.list(options),
      GetSession: ({ sessionId }) => manager.get(sessionId),
      PromptSession: ({ sessionId, prompt, idempotencyKey }) =>
        manager.prompt(sessionId, prompt, idempotencyKey),
      CancelSession: ({ sessionId }) => manager.cancel(sessionId),
      CloseSession: ({ sessionId }) => manager.close(sessionId),
      RenameSession: ({ sessionId, title }) => manager.rename(sessionId, title),
      SetSessionConfig: ({ sessionId, configId, value }) =>
        manager.setConfig(sessionId, configId, value),
      ReadSessionUpdates: ({ sessionId, limit, ...range }) =>
        manager.readUpdates(sessionId, { ...range, limit: Math.min(limit, maxPageSize) }),
      SessionUpdates: ({ sessionId, afterCursor }) => manager.updates(sessionId, afterCursor),
      AnswerPermissionRequest: ({ requestId, outcome }) =>
        Effect.asVoid(manager.answerPermission(requestId, outcome)),
      ResolvePermissionRequest: ({ requestId, outcome }) =>
        manager.answerPermission(requestId, outcome),
      SessionListUpdates: ({ after }) => manager.listUpdates(after),
      ResolveQuestionRequest: ({ requestId, outcome }) =>
        manager.answerQuestion(requestId, outcome),
      ListPendingQuestionRequests: ({ sessionId }) => manager.listPendingQuestions(sessionId),
      ListPendingPermissionRequests: ({ sessionId }) => manager.listPendingPermissions(sessionId),
      RemoveSessionWorktree: ({ sessionId }) => manager.removeWorktree(sessionId)
    })
  })
)
