import { ClientManagerRpcs, GitError } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { RpcMiddleware } from "effect/rpc"
import packageJson from "../package.json" with { type: "json" }
import { explainGitError } from "./GitFailure.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { Repositories } from "./Repositories.ts"
import { SessionManager } from "./SessionManager.ts"
import { Shutdown } from "./Shutdown.ts"

/** The most updates one `ReadSessionUpdates` returns. The client asks again. */
export const maxPageSize = 1000

/**
 * Logs a defect in a call, and tells the client only that there was one: what
 * a defect says can be anything, such as a path or a native session id.
 */
export class HideDefects extends RpcMiddleware.Service<HideDefects>()(
  "kunkodo/agent-manager/HideDefects"
) {
  static readonly layer = Layer.succeed(
    HideDefects,
    HideDefects.of((call, { rpc }) =>
      call.pipe(
        Effect.catchDefect((defect) =>
          Effect.logError(`${rpc._tag} failed unexpectedly`, defect).pipe(
            Effect.andThen(
              Effect.die("Something went wrong in the Agent Manager. Its log has the details.")
            )
          )
        )
      )
    )
  )
}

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
