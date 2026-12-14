---
id: 01a272b4-599d-7729-abf1-f0a4004e219e
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T03:59:11Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 23
  }
authority: externally-informed
source_trust: vendor source code (Effect 4.2.1 checkout) and vendor docs
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Agents, Agent Managers and clients call into the Workstream Coordinator"
---

## Choice

Effect RPC over WebSocket, with JSON serialization, and one `RpcGroup` per
boundary:

1. **Client ↔ Agent Manager:** sessions, agent output streams, terminals and
   permission prompts.
2. **Client ↔ Coordinator:** workstreams, entries, decisions and the inbox.
   Clients call the Coordinator directly, as the design says.
3. **Agent Manager ↔ Coordinator:** calls from the Agent Manager, plus the event
   feed. The Agent Manager is always the client, so the Coordinator never
   commands it.

**Cursor feeds are built by us.** A stream RPC takes `afterCursor` and emits
`{ cursor, event }` envelopes. On the server, it opens the live subscription
first, then replays events after the cursor, removes duplicates by cursor, and
merges the two. A request/response catch-up RPC serves polling. On the client,
the stream is retried with the last cursor. Effect's client fails in-flight
streams when it reconnects; it does not resume them.

**Agents use Effect's `McpServer.layerHttp`,** mounted on the Agent Manager's
HTTP router. A session token in the path or a header identifies the agent
session in middleware. The official `@modelcontextprotocol/sdk` is the fallback.

**Electron uses the web app's WebSocket client,** with no custom IPC.

**High-frequency agent output is coalesced on the server.** Browser WebSockets
can't apply backpressure.

**Two checks still to run:**

- whether the RPC client runs on Hermes, in the UI/phone spike;
- Claude Code and Codex against Effect's MCP server, in epic 1.

## Options rejected

- **tRPC or oRPC.** Their built-in resumable subscriptions are the one real
  advantage, and that's about 50 lines of our own code. Against them, we would
  lose:
  - Effect Schema end to end;
  - typed errors over the wire;
  - cancellation that reaches server handlers;
  - acknowledgement-based backpressure.
- **Effect RPC over HTTP for streams.** No acknowledgements or backpressure, and
  weaker cancellation.
- **Electron IPC.** A custom protocol to maintain, with no benefit over a
  WebSocket on localhost.
- **The official MCP SDK as the default.** Its schemas are Zod and its handlers
  return Promises, which sit awkwardly beside Effect.

## Rationale

From Effect 4.2.1's source:

- **Transports.** HTTP, WebSocket, socket, stdio and worker.
- **Streams.** Streaming RPCs, with socket acknowledgements for backpressure.
- **Cancellation.** Interrupting a client fiber sends `Interrupt` to the
  server's handler.
- **Reconnect.** Clients reconnect with exponential backoff by default.
- **Runtimes.** The client has no dependencies on Node.

`effect/rpc` and `effect/ai/McpServer` are both tagged unstable, so versions
stay pinned (0017).
