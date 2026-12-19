---
id: 01a28062-391b-7767-9a75-f90603bf413e
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T19:44:10Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 6
  }
authority: externally-informed
source_trust:
  vendor source code (openai/codex at rust-v0.177.4), the installed Claude Agent
  SDK's types (0.3.347) and its docs, and live runs of both agents
needs_review: true
supersedes: []
links:
  - docs/workstreams/agent-manager-core/entries/0017-decision-claude-driver-and-processes.md
  - docs/workstreams/agent-manager-core/entries/0018-decision-codex-behaviour.md
  - packages/protocol/src/Question.ts
---

## Choice

Questions from the agent are on for Claude and Codex, which agent-manager-core
0017 and 0018 had turned off for want of a client.

- **Their own updates and calls:** `question_request` and `question_resolved` in
  the session log, `ResolveQuestionRequest` (answering returns the cursor of its
  `question_resolved`, as 0008 requires) and `ListPendingQuestionRequests`. The
  list feed's summary counts pending question requests (`pendingQuestions`). A
  session is in `requires_action` until its questions and permissions are all
  settled.
- **One request per batch.** An agent may ask several questions at once; they
  are answered together, once. An answer gives, per question in order,
  zero-based option indices and optional free text. The agent's own keys and
  labels stay in the driver, which maps the answer back.
- **Kept like permission requests:** answered once, logged, and cancelled when
  the agent withdraws them, the turn ends or is cancelled, the session closes,
  or a restart cuts the turn off. The store keeps the cursors of the request and
  the resolution; the questions themselves are in the log.
- **Claude:** `AskUserQuestion` is no longer disallowed. It comes through the
  same `canUseTool` path as permissions, and is answered with the answers keyed
  by question text, as the SDK documents. Multi-select and previews are carried.
- **Codex:** `request_user_input`, in Codex's Default collaboration mode, which
  needs `features.default_mode_request_user_input` in the thread's
  configuration; Codex's collaboration mode stays Default in all of Kunkodo's
  modes. The tool itself is on by default, and an engineer who turned it off
  keeps it off.
- **Declined, each with a notice of its own:** a Codex question marked secret,
  since answers go into the transcript; and any Codex question without free text
  (`isOther: false`). In Codex 0.177.4 those are its own prompts, not the
  agent's: its fallback approval of MCP tool calls, used only when
  `features.tool_call_mcp_elicitation` is off, and "Install MCP servers?", whose
  answer writes to the engineer's global Codex configuration. An answer to a
  question must never grant a tool or install anything.
- **Nothing is answered for the engineer:** a Codex question marked nonblocking
  stays pending like any other.
- `QuestionOutcome`, like `PermissionOutcome`, is a closed union.

**Gaps between the agents,** which stay:

- Multi-select and previews are Claude's only. Claude may never fill previews:
  it sends them only when asked to, and the driver does not ask.
- Codex also has an asynchronous question tool, which asks in text with nothing
  to answer. In 0.177.4 Codex offers `request_user_input` only through its tool
  search, while the asynchronous tool is offered directly, so Codex may ask in
  text instead. The live test asks it to search for the tool first; with that,
  the round trip works.
- Claude's question is also logged as its `AskUserQuestion` tool call; Codex's
  names an item that never appears in the transcript. The UI hides Claude's tool
  call where it shows the question.
- A client from before questions sees `requires_action` with no permission
  pending, and can only cancel the turn. The desktop app checks the Agent
  Manager's version (0008), so this affects only other older clients.

## Options rejected

- **A permission subject for questions.** An older client would show a question
  as a permission prompt with options it cannot explain, and a question must
  never look like a grant.
- **Answering by label.** Labels are redacted for display and two can then read
  the same, so the driver could not map an answer back with certainty.
- **One request per question.** Both agents ask in batches and wait for the
  whole batch; answering part of one has no meaning for either.
- **An optional `pendingQuestions`.** Every newer client would need a second
  reading for its absence, and an older client drops the field anyway.
- **Switching Codex to its Plan collaboration mode,** where the tool is on
  without a feature flag. Plan mode changes how Codex works, not only what it
  may ask.
- **Showing Codex's fallback MCP approvals as questions,** or as permission
  requests by matching their option labels. The first would let a question grant
  a tool; the second hard-codes Codex's labels. MCP approvals arrive as
  elicitations, already shown as permission requests, unless the engineer turned
  that feature off.
- **Answering nonblocking Codex questions with their first option** after a
  wait, as Codex's own interface may. Nobody chose that answer.
- **Forcing `tools.experimental_request_user_input.enabled` on.** It is on by
  default; forcing it overrides an engineer who turned questions off, and also
  turns on the asynchronous tool for models whose catalogue lists it.
- **An open `QuestionOutcome`.** Clients send outcomes as well as read them, so
  an open union needs a separate shape for each direction; `PermissionOutcome`
  has the same limit, and both can change together later.

## Rationale

Epic 1 named questions as the first of the features it left off, since they work
much like permission requests. Separate updates keep older clients working
(agent-manager-core 0011) and keep questions from ever passing for grants.
