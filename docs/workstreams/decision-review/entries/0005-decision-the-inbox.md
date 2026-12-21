---
id: 01a29030-3ad5-7059-a846-ef644c88cbfd
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T21:23:29Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Needs review is a flag beside the status", "Inbox and requests"
  - docs/workstreams/workstream-coordinator-core/entries/0007-decision-pending-requests-from-the-log.md
  - docs/workstreams/client/entries/0015-decision-app-shell.md
---

## Choice

The inbox lists everything waiting on the engineer:

- **One item per report:** the decisions a session wrote since its previous
  report whose `needsReview` is open, grouped under that report. The grouping
  comes from the session every agent's entry already carries, taken in the
  Coordinator's log order, so no field links a report to its decisions. The turn
  alone would not do: one turn can write a decision, a report and another
  decision. Flagged decisions not yet followed by a report are grouped under
  their session. An item leaves the inbox when the engineer has acted on each of
  its decisions, as `needsReview` clears (0011).
- **The sessions' pending requests:** permission requests and questions from the
  agents, as links to their sessions. They stay the engineer's alone, as the
  design says of permission prompts.

## Options rejected

- **A field linking a report to its decisions.** The session and the log order
  already place a session's entries around its reports, and a new field would
  rely on the agent filling it in.
- **Decisions only.** The badge already counts sessions waiting on the engineer
  (client 0015); an inbox that left them out would not be the one place that
  says what is waiting. The operator: "Agree."

## Rationale

The design surfaces flags as one inbox item per report and treats permission
prompts and questions as requests on the engineer. Both are derived from data
the client already holds, so the inbox needs no new store.
