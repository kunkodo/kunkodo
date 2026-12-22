// An MCP server with no tools, for the live tests of the drivers, which run an
// agent without an Agent Manager: the agent is given it in place of the
// Agent Manager's, so that it connects as it does in a session. A test can give
// it instructions of its own, to see whether they reach the model; the Agent
// Manager's own server never takes any from outside.
import { NodeHttpServer } from "@effect/platform-node"
import { Context, Effect, Layer, Redacted } from "effect"
import { McpProtocol, McpServer } from "effect/ai"
import { HttpRouter, HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import type { PermissionRequest } from "@kunkodo/protocol"
import { createServer } from "node:http"
import { isDeepStrictEqual } from "node:util"
import { type KunkodoEndpoint, mcpPath } from "../../src/AgentMcp.ts"

/** Serves it until the scope closes, on a port of its own. */
export const emptyKunkodo = Effect.fnUntraced(function* (instructions?: string) {
  const served = yield* Layer.build(
    HttpRouter.serve(
      McpServer.layerHttp({
        name: "kunkodo",
        version: "0.0.0",
        ...(instructions === undefined ? {} : { instructions }),
        path: mcpPath,
        protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18]
      })
    ).pipe(Layer.provideMerge(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })))
  )
  const { address } = Context.get(served, HttpServer.HttpServer)
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("Expected a TCP port")
  return {
    url: `http://127.0.0.1:${address.port}${mcpPath}`,
    token: Redacted.make("live-test")
  } satisfies KunkodoEndpoint
})

const noteFields = new Set(["workstreamId", "text", "idempotencyKey"])

/**
 * Whether a permission request is for exactly the note a live test asked for:
 * Kunkodo's `write_note`, to that workstream, with that very text, and
 * nothing else. Only such a request may be allowed: the call runs on the
 * engineer's record. Both agents name the call `mcp__kunkodo__write_note`.
 */
export const isExpectedNote = (
  { subject }: Pick<PermissionRequest, "subject">,
  workstreamId: string,
  text: string
) => {
  if (subject.type !== "tool_call") return false
  const { name, rawInput } = subject.toolCall
  if (name !== "mcp__kunkodo__write_note") return false
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) return false
  const input = rawInput as Record<string, unknown>
  return (
    Object.keys(input).every((key) => noteFields.has(key)) &&
    input.workstreamId === workstreamId &&
    input.text === text &&
    (input.idempotencyKey === undefined || typeof input.idempotencyKey === "string")
  )
}

/**
 * Whether a permission request is for exactly the call a live test asked for:
 * Kunkodo's `tool`, with these fields and these values, an idempotency key at
 * most besides, and nothing else.
 */
export const isExpectedCall = (
  { subject }: Pick<PermissionRequest, "subject">,
  tool: string,
  expected: Readonly<Record<string, unknown>>
) => {
  if (subject.type !== "tool_call") return false
  const { name, rawInput } = subject.toolCall
  if (name !== `mcp__kunkodo__${tool}`) return false
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) return false
  const { idempotencyKey, ...input } = rawInput as Record<string, unknown>
  return (
    (idempotencyKey === undefined || typeof idempotencyKey === "string") &&
    isDeepStrictEqual(input, expected)
  )
}

/**
 * Whether a permission request is for exactly the workflow a live test asked
 * for: its name, its definition and what it is based on, and nothing else. The
 * tool takes a name repeated inside the definition, so that is no difference.
 */
export const isExpectedWorkflow = (
  { subject }: Pick<PermissionRequest, "subject">,
  expected: {
    readonly name: string
    readonly definition: object
    readonly basedOn?: { readonly workflowId: string; readonly version: number }
  }
) => {
  if (subject.type !== "tool_call") return false
  const { name, rawInput } = subject.toolCall
  if (name !== "mcp__kunkodo__write_workflow") return false
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) return false
  return [
    expected,
    { ...expected, definition: { ...expected.definition, name: expected.name } }
  ].some((accepted) => isDeepStrictEqual(rawInput, accepted))
}
