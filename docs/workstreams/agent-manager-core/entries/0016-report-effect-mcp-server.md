---
id: 01a279cf-a372-7dd7-bea3-6661f85daacc
kind: report
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T13:06:20Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 44
  }
links:
  - ../../repo-scaffolding/entries/0021-decision-rpc-layer.md
---

The check 0021 left for epic 1: do Claude Code and Codex work with Effect's own
MCP server over HTTP?

**They do. 0021 holds,** and its fallback, the official MCP SDK, is not needed.
A throwaway server on Effect 4.2.1's `McpServer.layerHttp`, with one tool that
echoes a word and names its session, was tried live with Claude Code 2.1.346
(Agent SDK 0.3.347) and Codex 0.177.4. No server code was kept: the real one is
left to epic 3.

## What worked with both agents

- They connect, list the tool, ask for permission, call it and get its result.
- Two sessions at once each reach the tool as themselves.
- After the server restarts between turns, the next call works.
- A tool's own error reaches the agent. A crash reaches it as a general message
  without details.
- If the server dies during a call, the call fails and neither agent repeats it.

Claude negotiates protocol version `2026-07-28`, and Codex `2025-06-18`. Each
agent was given the server for its own session only. The engineer's settings and
`~/.codex/config.toml` were not used for it and did not change.

## For epic 3

1. **Send the session's token in a header, not in the path.** Codex prints the
   whole URL in an error when the server is down, and a refused token in the
   path sends Claude into an OAuth login.
2. **Offer both protocol versions.** The two agents need different ones.
3. **Identify the session by its token on every call,** never by
   `Mcp-Session-Id`. Effect does not tie the two together.
4. **Tokens must outlive a restart of the server.** The agents keep the one they
   started with.
5. **Make tools that write idempotent.** The model may repeat a call that was
   lost after it took effect.
6. **Show a failed connection to the user.** Codex's model is never told why a
   tool is missing.
7. **Annotate each tool.** Effect marks tools as destructive unless told
   otherwise, and Codex shows that when it asks for approval.
8. **Codex ends a tool call after 300 seconds** unless `tool_timeout_sec` is
   raised, which matters for a tool that waits for a person.

## Not checked

Resuming a session with the server attached, "allow always" for its tools,
revoking a token during a session, and the Agent Manager's own drivers, whose
options were copied. Effect marks its whole MCP module unstable.
