---
id: 01a2906b-e452-7c2a-a1e6-ac07d78029ca
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T22:28:39Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0006-decision-events-to-the-agent.md
  - packages/protocol/src/AgentEvent.ts
  - apps/agent-manager/src/AgentEvents.ts
  - apps/agent-manager/src/KunkodoXml.ts
---

## Choice

- **The call.** `SendEvent(sessionId, event, idempotencyKey)` on the client
  protocol. The event is `decision_disputed` (workstream, decision, author,
  reason, which can be empty) or `decision_superseded` (workstream, decision,
  author, the new decision's id and choice); closed when sent, open when read.
  It answers as `PromptSession` does, with the message id and the cursor of its
  `user_message`. The key is scoped to the session and to events: the prompts'
  store keeps each key with where it came from (`key_scope`), so the same text
  as one of the engineer's prompt keys is another prompt. It is up to 200
  characters: a retry returns the first message, also once the session is
  closed. A new event to a closed session fails with `SessionClosed`, to a
  checker with `SessionIsChecker`.
- **The element.** One prompt per event, queued behind any turn as prompts are:

  ```
  <kunkodo-event kind="decision_superseded" workstream="…" decision="…" author="Ana" superseded-by="…">

  Use Postgres.

  </kunkodo-event>
  ```

  `kind`, `workstream`, `decision` and `author` (the author's name) always, and
  `superseded-by` for a supersede. The body is the reason or the new choice,
  escaped: `&` first, then `<` and `>`, and `"` too in an attribute. No CDATA.
  Nothing is cut: the protocol bounds the body at 100,000 characters, and the
  agent reads the rest of the record with `get_workstream`.

- **Its origin.** The `user_message` carries `origin: { type: "event", event }`,
  so a client can show a card in place of the engineer's message. An older
  client drops the field and shows the element as a user message.

## Options rejected

- **The new decision's id in the body.** The body is the author's words; an id
  there could be taken for part of them.
- **Cutting a long body.** A cut reason can say the opposite of the whole; the
  bound the protocol already has keeps a prompt within what the agents take.
- **CDATA.** A body can contain `]]>`, which would end it; escaping has no such
  case.
- **Events in the engineer's prompt keys,** with a prefix. A prompt keyed with
  that prefix would still take an event's place.

## Rationale

0006 settled an element the agent can tell from the engineer's words and a card
for the transcript; this is its format, with the bound the operator asked about
in 0007 answered by the protocol's own limit.
