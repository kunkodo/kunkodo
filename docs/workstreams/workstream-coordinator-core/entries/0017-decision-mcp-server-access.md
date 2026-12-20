---
id: 01a28e75-d897-78db-80f1-24e698883844
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T13:20:17Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-agents-and-the-coordinator.md
  - 0009-decision-shared-local-server.md
  - ../../agent-manager-core/entries/0016-report-effect-mcp-server.md
  - ../../repo-scaffolding/entries/0021-decision-rpc-layer.md
  - apps/agent-manager/src/KunkodoMcp.ts
  - apps/agent-manager/src/McpTokens.ts
  - packages/local-server/src/ConnectionGuard.ts
---

## Choice

**Who may reach the MCP server.** Effect's `McpServer.layerHttp` serves it at
`/mcp` on the Agent Manager's own port, on `127.0.0.1`.

- **The guard** (`@kunkodo/local-server`) names `/mcp` an agent route. It asks
  no client proof there, since an agent can send only static headers. It still
  checks `Host`, and refuses any request that carries an `Origin`, the desktop
  app's included: no web page has a reason to call it. A request without the
  token's header, `x-kunkodo-agent-token`, is refused there too. The header is
  among those that Effect redacts from its logs.
- **The token** is checked on every request, `initialize` included, before the
  MCP server reads it. It says which session calls; `Mcp-Session-Id` is never
  used for that, and Claude's protocol has none.
- **Each agent process gets a new token** as it starts, 32 random bytes, which
  replaces the session's last one: by then that process has ended
  (`endLeftovers` runs before every open). Only its SHA-256 is stored, in the
  Agent Manager's SQLite (`mcp_tokens`). It outlives a restart of the Agent
  Manager, and stops working the moment its session is closed: the lookup joins
  the sessions that are open.
- **A refusal is a 403,** never a 401, which an MCP client takes as the start of
  an OAuth login that no agent of ours can do. A store failure is a 503.
- **Protocol versions:** 2026-07-28 (Claude Code), 2025-06-18 (Codex), and
  2025-11-25 for a Codex that moves on.

## Options rejected

- **The client's proof of possession for agents too.** Neither agent can make a
  challenge and a WebSocket subprotocol; they send a fixed set of headers.
- **The token in the path.** Codex prints the whole URL in an error, and a
  refused path sends Claude into an OAuth login (0016).
- **One token per session, kept for its whole life.** A new process needs the
  token again, so the Agent Manager would have to store it readable, or derive
  it from a secret that sits beside the database. A token per process is stored
  as a hash, and an old process's token opens nothing.
- **Tokens derived from the client token,** as an HMAC over the session id.
  Nothing would be stored, but deleting the client token, which is how the
  engineer renews it, would cut off every running agent, and the brief asked for
  tokens kept in the Agent Manager's database.
- **Sessions known by `Mcp-Session-Id`.** Effect does not tie it to anything a
  caller proves, and Claude's 2026-07-28 protocol has no MCP sessions.
- **Allowing the origins that the settings allow, as the RPC routes do.** The
  desktop app's page has no business with the agents' server, and a page that
  got a token from somewhere could then write as an agent.
- **401 for a missing or wrong token.** See above: it starts OAuth.

## Rationale

The design routes agents through the Agent Manager so that an entry's session
comes from the process that runs it (0003). The token is what ties a request to
that process: the agent cannot choose it, and it is worth nothing once the
process or the session is gone. Keeping the route behind the same guard, with
the proof swapped for a token, leaves one place that decides who gets in.
