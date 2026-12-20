import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { agentTokenHeader } from "@kunkodo/local-server"
import { desktopOrigin, type SessionId } from "@kunkodo/protocol"
import { Effect, Redacted } from "effect"
import { kunkodoToolNames } from "./AgentMcp.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { initializeLegacy, postMcp, statelessRequest, statusOfMcp } from "./test/McpHttp.ts"
import { seedRepository } from "./test/TestGit.ts"
import { text } from "./test/TestManager.ts"
import { connect, serverAddress, serverAt } from "./test/TestServer.ts"
import { tempDataDir } from "./test/TestStores.ts"

/** What an ordinary session sees: every tool but the checker's own. */
const ordinaryTools = kunkodoToolNames.filter((name) => name !== "write_check")

/**
 * A server with a session whose agent has started, and the MCP endpoint and
 * token that the agent was given.
 */
const withAgent = <A, E>(
  test: (agent: {
    readonly port: number
    readonly url: string
    readonly token: string
    readonly client: Effect.Success<ReturnType<typeof connect>>
    readonly sessionId: SessionId
  }) => Effect.Effect<A, E, any>
) =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    return yield* Effect.gen(function* () {
      const driver = yield* FakeDriver
      const { port } = yield* serverAddress
      const client = yield* connect()
      const project = yield* client.RegisterProject({ name: "p", path: yield* seedRepository })
      const session = yield* client.CreateSession({ projectId: project.id, agent: "claude" })
      yield* client.PromptSession({ sessionId: session.id, prompt: text("hello") })
      const agent = yield* driver.nextSession
      const { url, token } = agent.options.kunkodo
      return yield* test({
        port,
        url,
        token: Redacted.value(token),
        client,
        sessionId: session.id
      })
    }).pipe(Effect.scoped, Effect.provide(serverAt(dataDir)))
  }).pipe(Effect.provide(NodeServices.layer))

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" }
  }
}

describe("Kunkodo's MCP server", () => {
  it.live("gives each agent the address it listens on, and lets in its token alone", () =>
    withAgent(({ port, url, token }) =>
      Effect.gen(function* () {
        assert.strictEqual(url, `http://127.0.0.1:${port}/mcp`)
        // No client proof is asked for: an agent cannot make one.
        const { answer } = yield* initializeLegacy(port, { [agentTokenHeader]: token })
        assert.strictEqual(answer.status, 200)
        assert.strictEqual(answer.message?.result?.serverInfo?.name, "kunkodo")
        // No instructions, in the protocol of either agent: Kunkodo's guidance
        // is in each agent's own session instructions (decision-review 0029).
        assert.notProperty(answer.message?.result, "instructions")
        const discovered = yield* statelessRequest(
          port,
          "server/discover",
          {},
          {
            [agentTokenHeader]: token
          }
        )
        assert.strictEqual(discovered.status, 200)
        assert.isArray(discovered.message?.result?.supportedVersions)
        assert.notProperty(discovered.message?.result, "instructions")

        // Without it, with another, or with an empty one, the answer is 403,
        // never the 401 that would start an MCP client's OAuth login.
        for (const headers of [
          {},
          { [agentTokenHeader]: "x".repeat(43) },
          { [agentTokenHeader]: "" }
        ])
          assert.strictEqual((yield* postMcp(port, initialize, headers)).status, 403)
      })
    )
  )

  it.live("refuses any web page, the desktop app's too, and any other Host", () =>
    withAgent(({ port, token }) =>
      Effect.gen(function* () {
        const ours = { [agentTokenHeader]: token }
        for (const origin of [desktopOrigin, "https://example.com", "null"])
          assert.strictEqual(
            (yield* postMcp(port, initialize, { ...ours, origin })).status,
            403,
            origin
          )
        assert.strictEqual(
          (yield* postMcp(port, initialize, { ...ours, host: `localhost:${port}` })).status,
          403
        )
      })
    )
  )

  it.live("serves Codex's protocol and Claude's, each with the tools", () =>
    withAgent(({ port, token }) =>
      Effect.gen(function* () {
        const ours = { [agentTokenHeader]: token }
        const { headers } = yield* initializeLegacy(port, ours)
        const legacy = yield* postMcp(
          port,
          { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
          headers
        )
        const names = (answer: typeof legacy) =>
          (answer.message?.result?.tools ?? []).map(({ name }: { name: string }) => name)
        assert.deepStrictEqual(names(legacy), ordinaryTools)

        const stateless = yield* statelessRequest(port, "tools/list", {}, ours)
        assert.strictEqual(stateless.status, 200)
        assert.deepStrictEqual(names(stateless), ordinaryTools)
        // The session is known by the token, not by an MCP session.
        assert.isUndefined(stateless.headers["mcp-session-id"])
      })
    )
  )

  it.live("answers Codex's GET and DELETE with 405, which it takes", () =>
    withAgent(({ port, token }) =>
      Effect.gen(function* () {
        const { headers } = yield* initializeLegacy(port, { [agentTokenHeader]: token })
        assert.strictEqual(
          yield* statusOfMcp(port, "GET", { ...headers, accept: "text/event-stream" }),
          405
        )
        assert.strictEqual(yield* statusOfMcp(port, "DELETE", headers), 405)
      })
    )
  )

  it.live("tells the agent when the Coordinator is down", () =>
    withAgent(({ port, token }) =>
      Effect.gen(function* () {
        const answer = yield* statelessRequest(
          port,
          "tools/call",
          { name: "list_workstreams", arguments: {} },
          { [agentTokenHeader]: token }
        )
        assert.isTrue(answer.message?.result?.isError)
        assert.include(
          answer.message?.result?.content?.[0]?.text,
          "The Workstream Coordinator is unavailable: it is not running"
        )
      })
    )
  )

  it.live("stops taking the token once its session is closed", () =>
    withAgent(({ port, token, client, sessionId }) =>
      Effect.gen(function* () {
        const ours = { [agentTokenHeader]: token }
        assert.strictEqual((yield* postMcp(port, initialize, ours)).status, 200)
        yield* client.CloseSession({ sessionId })
        assert.strictEqual((yield* postMcp(port, initialize, ours)).status, 403)
      })
    )
  )
})
