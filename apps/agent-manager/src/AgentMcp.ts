import { agentTokenHeader } from "@kunkodo/local-server"
import { Redacted } from "effect"

// How each agent is given Kunkodo's MCP server, for the session it runs
// (workstream-coordinator-core 0019). Only in the options of the session's own
// process: neither agent's settings files are touched, and the engineer's own
// MCP servers load beside it as before.

/** The server's name, as both agents show it and prefix its tools with. */
export const kunkodoServer = "kunkodo"

/** The path of the MCP server on the Agent Manager's port. */
export const mcpPath = "/mcp"

/** Every tool of Kunkodo's MCP server (`KunkodoTools.ts`). */
export const kunkodoToolNames = [
  "list_workstreams",
  "get_workstream",
  "get_session_workstream",
  "write_note",
  "write_report",
  "write_decision",
  "create_workstream"
] as const
export type KunkodoToolName = (typeof kunkodoToolNames)[number]

/**
 * How long an agent waits for one of the tools. The longest a tool can take
 * is the Coordinator's limits, 3 seconds to connect and 10 to answer (0018):
 * none of them waits for a person.
 */
export const toolTimeoutSeconds = 60

/** Where an agent process finds the MCP server, and the token it sends. */
export interface KunkodoEndpoint {
  readonly url: string
  readonly token: Redacted.Redacted<string>
}

/** The header that carries the token, which only the session's process gets. */
const headersOf = ({ token }: KunkodoEndpoint) => ({ [agentTokenHeader]: Redacted.value(token) })

/**
 * Claude Code's options for the server: an HTTP server of the SDK's
 * `mcpServers`, which adds to the engineer's own, and its tools allowed
 * without asking (0019). `alwaysLoad` has Claude Code connect before the
 * first prompt, so that its report of the servers says whether it did.
 */
export const claudeMcpOptions = (endpoint: KunkodoEndpoint) => ({
  mcpServers: {
    [kunkodoServer]: {
      type: "http" as const,
      url: endpoint.url,
      headers: headersOf(endpoint),
      alwaysLoad: true,
      timeout: toolTimeoutSeconds * 1000
    }
  },
  allowedTools: kunkodoToolNames.map((name) => `mcp__${kunkodoServer}__${name}`)
})

/**
 * Codex's thread config for the server: keys of `config.toml`, as overrides
 * of this thread alone, which keep the engineer's other `mcp_servers`. Its
 * tools are approved without asking (0019). Not `required`: a server that
 * fails to start must not stop the session, which says so instead.
 */
export const codexMcpConfig = (endpoint: KunkodoEndpoint): Record<string, unknown> => {
  const key = `mcp_servers.${kunkodoServer}`
  return {
    [`${key}.url`]: endpoint.url,
    [`${key}.http_headers`]: headersOf(endpoint),
    [`${key}.enabled`]: true,
    [`${key}.required`]: false,
    [`${key}.tool_timeout_sec`]: toolTimeoutSeconds,
    [`${key}.default_tools_approval_mode`]: "approve"
  }
}
