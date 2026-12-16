---
id: 01a27717-87aa-71ce-9bc3-15f47b72d671
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T00:26:00Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 2
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Agent Manager" and "How the work is organised"
---

## Choice

Epic 1 builds the Agent Manager's session core:

- the internal session interface, following ACP v2's lifecycle (create, prompt,
  stream output, cancel a turn, close, resume);
- the session store: sessions and transcripts in the Agent Manager's SQLite
  database (0020), so they survive a restart;
- a worktree per session by default, with a shared checkout as an option;
- permission prompts raised as requests on the session and answered over
  `ClientManagerRpcs`;
- idle shutdown, resume on demand, and the restart notice that tells a resumed
  session it may have lost work;
- `ClientManagerRpcs` grown from `Health` to the session, output-stream and
  permission RPCs (0021).

The drivers are decided separately (0002).

Out of scope, for later epics: the MCP server that forwards to the Workstream
Coordinator and the automatic recording of external actions (they need epic 3);
workstream attachment and entries (epics 3 and 4); terminals, diff review and
browser preview; same-owner dispatch between sessions and machines; starting the
workflow engine inside the Agent Manager (epic 6); remote install, upgrade
draining and ACP drivers for other agents.

The first step is to check whether the Agent SDK starts the CLI in bare mode,
since the answer could supersede 0012 and shapes the Claude driver.

## Options rejected

- **Terminals in this epic.** They run on the Agent Manager, but nothing in
  epics 1 to 3 needs them, and they would widen the session interface before it
  has been tested against two drivers.
- **Including the MCP server now.** Its main job is forwarding to the Workstream
  Coordinator, which does not exist until epic 3.

## Rationale

After epics 1 to 3 the product is built inside itself. For that, epic 2's client
needs sessions it can start, talk to, approve and stop, and that survive the
Agent Manager restarting. Everything here serves that; everything left out can
wait without blocking it.
