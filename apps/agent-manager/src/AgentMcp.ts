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
 * The tools that only read the record, approved for the session for both
 * agents. The others add to it, so they go by the session's mode like any
 * other change (0019, agent-manager-core 0018).
 */
export const kunkodoReadTools = [
  "list_workstreams",
  "get_workstream",
  "get_session_workstream"
] as const satisfies ReadonlyArray<KunkodoToolName>

const writeTitles: Record<string, string> = {
  write_note: "Write a note in this session's workstream?",
  write_report: "Write a report in this session's workstream?",
  write_decision: "Record a decision in this session's workstream?",
  create_workstream: "Create a workstream for this session?"
}

const excerpt = (text: unknown, length = 400) => {
  if (typeof text !== "string" || !text.trim()) return undefined
  const one = text.trim()
  return one.length > length ? `${one.slice(0, length)}…` : one
}

/**
 * What the engineer is asked when an agent wants to use one of Kunkodo's
 * tools that write, the same for both agents, or nothing for another tool.
 * The words are the agent's, shown as such.
 */
export const kunkodoApproval = (
  tool: string,
  input: unknown
): { readonly title: string; readonly description: string } | undefined => {
  const title = writeTitles[tool]
  if (title === undefined) return undefined
  const fields =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {}
  const said = excerpt(fields.text ?? fields.choice ?? fields.title)
  return {
    title,
    description: [
      said === undefined ? undefined : `The agent wrote: ${said}`,
      tool === "create_workstream"
        ? "The session goes into the new workstream, which becomes active."
        : "Entries are never changed afterwards; a later entry can correct it."
    ]
      .filter(Boolean)
      .join("\n\n")
  }
}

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
 * `mcpServers`, which adds to the engineer's own, and its reading tools
 * allowed without asking (0019). The others go by the mode, through
 * `canUseTool` where it asks. `alwaysLoad` has Claude Code connect before the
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
  allowedTools: kunkodoReadTools.map((name) => `mcp__${kunkodoServer}__${name}`)
})

/**
 * Codex's thread config for the server: keys of `config.toml`, as overrides
 * of this thread alone, which keep the engineer's other `mcp_servers`. Its
 * reading tools are approved; the others need approval (`writes`), which
 * Codex asks for, has its reviewer decide, or refuses, as its approval policy
 * says (0019). Not `required`: a server that fails to start must not stop the
 * session, which says so instead.
 */
export const codexMcpConfig = (endpoint: KunkodoEndpoint): Record<string, unknown> => {
  const key = `mcp_servers.${kunkodoServer}`
  return {
    [`${key}.url`]: endpoint.url,
    [`${key}.http_headers`]: headersOf(endpoint),
    [`${key}.enabled`]: true,
    [`${key}.required`]: false,
    [`${key}.tool_timeout_sec`]: toolTimeoutSeconds,
    [`${key}.default_tools_approval_mode`]: "writes",
    ...Object.fromEntries(
      kunkodoReadTools.map((tool) => [`${key}.tools.${tool}.approval_mode`, "approve"])
    )
  }
}
