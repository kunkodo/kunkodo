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
Read the turn and record a candidate by session and workstream under the same
lock that guards capture, before sending a decision write to the Coordinator. At
capture, move unprocessed candidates through the current turn to the current
boundary. A write that arrives after its turn already has a snapshot queues for
the next boundary. It still names its actual turn in the Coordinator's log.

A turn's checks run in order within each session and workstream. The last
committed check still sets the starting point for the diff, tool calls and
reports. Read this session's decisions in the workstream through the current
boundary and exclude the IDs that any check's results already name.
`write_check` requires a result for every decision given to it. Decisions beyond
the 100-decision cap and decisions from a run that wrote no check stay eligible,
as do decisions that land after the checker reads the log. An attempted write
starts no checker when the log has no uncovered decision.

Keep due turn checks durable with their snapshots. An unavailable Coordinator or
a store error leaves a turn due. The worker logs the error and retries after one
second, doubling up to 30 seconds on consecutive failures. A definite refusal
clears the interval and leaves a notice. A restart also resumes watching checker
sessions that already exist.

The first release with a checker uses turn checks throughout the wire and
storage schemas. Agent Manager 0.5 and Coordinator 0.3 have no checker. The
interim report forms only existed on this branch, so the Agent Manager's checker
migration creates the final schema directly.

Capture stays under the session lock. Until it finishes, a normally ending turn
still appears running and prompt, close and cancel can wait for the in-flight
decision write and the checkout snapshot. A Coordinator call has three seconds
to connect and ten to answer. A snapshot has 30 seconds.

The inbox shows one open interval per session and workstream. When a check
splits it, the interval that closes keeps the draft comment and agent delivery
choice. Each decision keeps its checkbox selection wherever it lands.

## Options rejected

- **Snapshot after the checker starts.** A queued prompt could already have
  changed the checkout and added tool calls.
- **Release the session lock during capture.** Dispatch, cancellation, process
  failure and restart recovery would need an explicit state for a turn whose
  agent has ended and whose evidence is still being captured.
- **Check only successful turns.** Cancellation, process loss and errors can
  leave committed decisions that still need review.
- **Check later turns in parallel within a workstream.** An earlier check
  determines which decisions the next checker still needs to cover.
- **Keep compatibility with the interim report forms.** No released service
  wrote them, and keeping them adds branches to the checker and inbox.

## Rationale

The checkout and transcript position describe one boundary. The Coordinator's
committed entries decide what is due, including a decision whose reply was lost,
and the last committed check keeps coverage from advancing past work the checker
did not review.
