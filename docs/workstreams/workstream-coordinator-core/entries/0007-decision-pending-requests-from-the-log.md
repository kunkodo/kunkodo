---
id: 01a28ca8-939e-79ae-8023-35b5826bb202
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T04:56:27Z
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
  - docs/workstreams/client/workstream.md # "Small fixes found by the final review"
  - docs/workstreams/client/entries/0011-decision-questions-from-the-agent.md
  - docs/workstreams/client/entries/0013-decision-client-layer.md
  - packages/client/src/Transcript.ts
---

## Choice

The desktop client does not call `ListPendingQuestionRequests`, on reconnect or
otherwise. It keeps finding a session's pending questions, as it finds its
pending permission requests, in the session's log: a `question_request` with no
`question_resolved` after it is pending. The call stays in the protocol, as
`ListPendingPermissionRequests` does, which no client calls either.

## Options rejected

- **Calling it on reconnect, to recover pending questions.** Nothing is lost on
  reconnect: the transcript feed resumes from its cursor and the log is gapless
  (client 0013), so every `question_request` and `question_resolved` reaches the
  fold. A second source would have to be reconciled with the log, and a list
  read at another moment than the feed's cursor can disagree with it, which is
  inferring state from data that arrives late.
- **Calling it on opening a session, before the transcript is caught up.** It
  would show a question card before the transcript around it, and the card would
  still have to wait for the log to learn of its answer.
- **Removing the call.** It is part of the protocol that older and other clients
  may use (agent-manager-core 0011), and a client that does not fold the whole
  log, such as a phone notification, needs it.

## Rationale

The log is the one record of what a session asked and what was answered, and the
client already reads all of it. Questions and permission requests are kept alike
(client 0011), so they are found alike.
