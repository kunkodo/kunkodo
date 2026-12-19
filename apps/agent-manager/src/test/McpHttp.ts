// Test support: speaks MCP over HTTP to the server as an agent does, with
// exactly the headers a test gives. Only the tests import this.
import { Effect } from "effect"
import { request } from "node:http"

export interface McpAnswer {
  readonly status: number | undefined
  readonly headers: Record<string, string | ReadonlyArray<string> | undefined>
  /** The JSON-RPC message of the answer, from JSON or from an event stream. */
  readonly message: { readonly result?: any; readonly error?: any } | undefined
}

const messageOf = (type: string | undefined, body: string) => {
  if (body === "") return undefined
  if (type?.startsWith("text/event-stream")) {
    const data = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line !== "")
      .at(-1)
    return data === undefined ? undefined : JSON.parse(data)
  }
  return type?.startsWith("application/json") ? JSON.parse(body) : undefined
}

/** The status of a request to `/mcp` with no body, such as Codex's GET and DELETE. */
export const statusOfMcp = (port: number, method: string, headers: Record<string, string>) =>
  Effect.tryPromise(
    (signal) =>
      new Promise<number | undefined>((resolve, reject) => {
        request({ host: "127.0.0.1", port, method, path: "/mcp", signal, headers }, (response) => {
          response.resume()
          resolve(response.statusCode)
        })
          .on("error", reject)
          .end()
      })
  )

/** POSTs one JSON-RPC message to `/mcp` on the port. */
export const postMcp = Effect.fn("postMcp")(function* (
  port: number,
  body: object,
  headers: Record<string, string> = {},
  { setHost = true }: { readonly setHost?: boolean } = {}
) {
  const text = JSON.stringify(body)
  return yield* Effect.tryPromise(
    (signal) =>
      new Promise<McpAnswer>((resolve, reject) => {
        request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/mcp",
            signal,
            setHost,
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "content-length": Buffer.byteLength(text),
              ...headers
            }
          },
          (response) => {
            let received = ""
            response.setEncoding("utf8")
            response.on("data", (chunk: string) => (received += chunk))
            response.on("end", () =>
              resolve({
                status: response.statusCode,
                headers: response.headers,
                message: messageOf(response.headers["content-type"], received)
              })
            )
          }
        )
          .on("error", reject)
          .end(text)
      })
  )
})

/** Codex's way in: an MCP session of the 2025-06-18 protocol. */
export const initializeLegacy = Effect.fn("initializeLegacy")(function* (
  port: number,
  headers: Record<string, string>
) {
  const answer = yield* postMcp(
    port,
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" }
      }
    },
    headers
  )
  const session = answer.headers["mcp-session-id"]
  if (typeof session !== "string") return { answer, headers }
  const inSession = { ...headers, "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" }
  yield* postMcp(port, { jsonrpc: "2.0", method: "notifications/initialized" }, inSession)
  return { answer, headers: inSession }
})

/** Claude's way in: a request of the 2026-07-28 protocol, which has no session. */
export const statelessRequest = (
  port: number,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string>
) =>
  postMcp(
    port,
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }
        }
      }
    },
    {
      ...headers,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {})
    }
  )
