---
id: 01a29efa-0f47-75f6-a90f-54fe39e7e148
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T18:18:37Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 5
  }
authority: externally-informed
source_trust:
  vendor source code (Effect 4.2.1 checkout: `cluster/MessageStorage.ts`
  `clearAddress` and `deleteProcessed`, `cluster/ClusterWorkflowEngine.ts`'s
  rule against deleting stored rows while a runner is live)
needs_review: true
supersedes:
  - 01a29e15-8a35-7099-bd7b-89ab28d88aed # runs and steps (0003)
links:
  - docs/workstreams/workflows/entries/0003-decision-runs-and-steps.md
  - docs/workstreams/workflows/entries/0011-decision-agent-manager-runs.md
  - docs/workstreams/repo-scaffolding/entries/0023-decision-workflow-engine.md
---

## Choice

0003 as it was, with two changes: a branch may also go to the run's end, and a
run's engine rows are kept after it ends rather than pruned. Restated whole,
since a superseded decision is superseded whole.

Runs happen on the Agent Manager that enabled the workflow, on the engine
repo-scaffolding 0023 chose, started inside the Agent Manager on its SQLite file
with a table prefix of Kunkodo's own. A run is the interpreter workflow with the
pinned definition and the trigger's inputs as its payload, keyed so that one
trigger starts one run (0004).

**Step kinds:**

- **Agent:** starts a new session in the run's workstream with the agent, mode,
  model and prompt the step names, or continues the run's previous session. The
  step ends when that turn ends. Its typed result: how the turn ended
  (`completed`, `failed`, `cancelled`), the decisions it wrote, and its last
  message's text. Permission requests and questions in that session reach the
  engineer as they do today.
- **Write:** one outside write (0005). Its typed result: `done` or `failed`,
  with the reason.
- **Branch:** tests a field of an earlier step's typed result against a literal
  value and goes to a named step, **or to the run's end, which ends the run as
  completed**. A branch that goes back is a loop, and every loop has a cap;
  reaching it ends the run as failed.

A run never pauses for a person: there are no gates and no "wait for an event"
step in epic 6 (0001). A run that waits on an agent step waits durably, and an
Agent Manager restart resumes it where it was.

**What the engineer sees** comes from a run and step table the steps write,
derived and not authoritative (0023): each run's state, its current step, and
each step's result. **A run's engine rows are kept after it ends;** nothing
prunes them. The engineer can cancel a run.

## Options rejected

- **Gates and waiting for events** in epic 6 (0001).
- **Agent steps that prompt the session the trigger came from.** That session
  belongs to the engineer's own work; a run writing into it would interleave two
  owners' prompts. A run starts its own sessions, which the engineer can open.
- **An uncapped loop,** which the design rules out.
- **Only named steps as branch targets** (0003 as approved). A workflow could
  not skip its last step, such as a comment only for a run whose agent
  completed. The operator, on a branch going to the end: "This is fine."
- **Pruning a run's engine rows once it ends** (0003 as approved). Effect 4.2.1
  has no safe way while a runner is live: `deleteProcessed` works by entity type
  and age and would delete a finished activity of a run still waiting, and the
  engine forbids deleting stored rows while a runner is live. Pruning at the
  Agent Manager's start with `clearAddress` was possible only by rebuilding the
  engine's unexported entity-type naming. The operator: "We don't necessarily
  want to prune completed runs."

## Rationale

Ending a run from a branch is what makes a conditional last step possible, and
it has a plain equivalent in code (an early return), so ejecting stays as easy.
Keeping engine rows avoids depending on the engine's internal naming and keeps a
finished run's history, at the cost of a database that grows with runs.
