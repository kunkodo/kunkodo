---
id: 01a2a399-c3cc-78d0-96f1-88eb079468e8
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T15:51:33Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 2
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Teammates see the whole run and transcript"
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
  - docs/workstreams/workstream-coordinator-core/entries/0001-decision-epic-3-scope.md
  - docs/workstreams/evidence-pointers-jira/entries/0009-decision-capture-and-deliver-turn-evidence.md
---

## Choice

**What is uploaded.** The Agent Manager uploads the whole update log of every
session attached to a workstream (agent-manager-core 0011): from the session's
first update, once it is attached, and each update after, in order. A session in
no workstream is not uploaded. A session moved to another workstream keeps its
transcript; the transcript belongs to the session, not the workstream.

**How.** A durable worker per Agent Manager, like the evidence worker
(evidence-pointers-jira 0009): it sends updates in cursor order from the last
the Coordinator confirmed, each batch a write keyed by the session and its
cursor range, so a repeat is written once. It waits and retries while the
Coordinator is away. This is the Agent Manager pushing data, never the
Coordinator asking for it.

**Bounds.** Each update has a size cap, and an update over it is kept cut, with
a marker saying how much was left out. The cap is chosen from this machine's
real Claude and Codex transcripts during the step. A batch stays under the
Coordinator's request bound.

**Secrets.** Kunkodo already declines an agent's request for a secret, because
answers are kept in the transcript (`CodexApprovals.ts`), so no answer to one is
in it to upload. What a tool printed is uploaded as it is; the app says, when a
session is first attached to a workstream on a team Coordinator, that its
teammates will read its transcript.

**Who reads it.** Any member. A session on another machine opens read-only in
the app from the Coordinator's copy, with the machine and member it belongs to.
A session on this machine is still read from its own Agent Manager, which is
complete and live.

**On a solo Coordinator too.** The upload is the same on every Coordinator, so
there is one path, and an import (0006) carries transcripts to a team. The cost
is a second copy on the engineer's own machine.

## Options rejected

- **The Coordinator fetching a transcript from the Agent Manager on request.**
  The Coordinator never asks an Agent Manager for anything (repo-scaffolding
  0021), and a transcript would be unreadable while that machine is off.
- **Uploading only the turns that wrote decisions,** or the evidence's spans.
  Teammates see the whole transcript in the design; a span alone loses the
  context of the turns around it.
- **Uploading only to a team Coordinator.** Two paths, and a solo record would
  reach a team without its transcripts.
- **No cap.** A tool's output can be megabytes, and every member's client would
  read it.

## Rationale

The design promises that teammates see the whole run and transcript, and the
transcript lives only on the machine that ran it. Pushing it to the Coordinator
as it is written keeps the Coordinator passive and makes the record complete
wherever it is read.
