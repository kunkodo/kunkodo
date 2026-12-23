---
id: 01a29e15-8a35-7099-bd7b-89ab28d88aed
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:09:01Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 3
  }
authority: externally-informed
source_trust:
  vendor source code (Effect 4.2.1 checkout) and a throwaway run of the engine
  on a SQLite file, restarted while a run waited
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workflows": "Control flow stays in the engine"
  - docs/workstreams/repo-scaffolding/entries/0023-decision-workflow-engine.md
---

## Choice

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
  value and goes to a named step. A branch that goes back is a loop, and every
  loop has a cap; reaching it ends the run as failed.

A run never pauses for a person: there are no gates and no "wait for an event"
step in epic 6 (0001). A run that waits on an agent step waits durably, and an
Agent Manager restart resumes it where it was.

**What the engineer sees** comes from a run and step table the steps write,
derived and not authoritative (0023): each run's state, its current step, and
each step's result. A run's engine rows are pruned once it ends. The engineer
can cancel a run.

## Options rejected

- **Gates and waiting for events** in epic 6 (0001).
- **Agent steps that prompt the session the trigger came from.** That session
  belongs to the engineer's own work; a run writing into it would interleave two
  owners' prompts. A run starts its own sessions, which the engineer can open.
- **An uncapped loop,** which the design rules out.

## Rationale

These three step kinds are enough for "when this happens, have an agent do this,
then tell the outside system", which is the case the design starts from. The
engine already persists a run across restarts on SQLite: a run waiting in the
throwaway test resumed after the engine was rebuilt on the same file, without
re-running the step it had finished.
