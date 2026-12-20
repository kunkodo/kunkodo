---
id: 01a291cb-c938-7781-99ee-ea1f6f7d5947
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T04:53:01Z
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
  - 0011-decision-checker-input.md
  - 0025-decision-checks-follow-turns.md
  - apps/agent-manager/src/SessionActors.ts
  - apps/agent-manager/src/CheckerStore.ts
  - apps/agent-manager/src/Checker.ts
---

## Choice

Capture the checkout and log position at turn end, before dispatching another
prompt. Use the same boundary for a normal end, a cancellation or an error. On
restart, settle a cut-off turn and capture its evidence before starting another.
Record candidates by session, turn and workstream before sending a decision
write to the Coordinator. Check its log for a decision from that exact turn, so
a refused write or a replay of an older write starts no checker.

A turn's checks run in order within each session and workstream. Start the
interval after the last turn that yielded a check. A checker that fails leaves
its decisions available for the next interval. Keep due turn checks durable with
their snapshots. A restart also resumes watching checker sessions that already
exist. The upgrade keeps earlier report checks and their sessions readable and
drops unscheduled report triggers.

The inbox shows one open interval per session and workstream. When a check
splits it, the interval that closes keeps the draft comment and agent delivery
choice. Each decision keeps its checkbox selection wherever it lands.

## Options rejected

- **Snapshot after the checker starts.** A queued prompt could already have
  changed the checkout and added tool calls.
- **Check only successful turns.** Cancellation, process loss and errors can
  leave committed decisions that still need review.
- **Check later turns in parallel within a workstream.** Whether an earlier
  checker produces a check determines the next interval's lower bound.

## Rationale

The checkout and transcript position describe one boundary. The Coordinator's
committed entries decide what is due, including a decision whose reply was lost,
and the last committed check keeps coverage from advancing past work the checker
did not review.
