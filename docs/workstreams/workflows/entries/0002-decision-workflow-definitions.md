---
id: 01a29e15-8a35-7d47-b8ff-f7ddef19572b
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
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workflows"
  - docs/workstreams/repo-scaffolding/entries/0023-decision-workflow-engine.md
---

## Choice

**A workflow is data or code.** Data is for simple workflows and basic
automations; code is for the rest, and comes later. Epic 6 builds data
workflows, and nothing in them is something code could not do the same way.

- **Ejectable to code.** Every step kind is a function of one typed TypeScript
  API in `@kunkodo/workflow`. The interpreter for data workflows only calls that
  API; it has no behaviour of its own. Data gets no expression language and no
  step kind that exists only as data, so a definition can later be printed as a
  module that calls the same functions. A test uses every step kind from code.
- **In the Coordinator's library,** kept by the Coordinator, not in a
  workstream. Each workflow has a name, and every save is a new version that
  never changes. A version records its definition, the session and agent that
  wrote it, and when. The library's record of a workflow says it is a data
  workflow, read open, so a code workflow can be added beside it.
- **Written by chat.** Agents get MCP tools, the same for Claude and Codex:
  `write_workflow`, which checks a definition against the schema and saves it as
  a new version, answering with problems in plain words; `get_workflow`; and
  `list_workflows`. `write_workflow` is a write, approved by the session's mode
  as the other writes are. Checker sessions do not get them.
- **Enabled by the owner, never by an agent.** The engineer enables a version on
  this Agent Manager, for one workstream (0004). Enabling is consent to what the
  version does, outside writes included (0005). When the library has a newer
  version, the Agent Manager offers it and the engineer accepts it or not. A run
  finishes on the version it started with (repo-scaffolding 0023).
- **Read-only in the app:** the engineer sees a version as a vertical list of
  its steps, with the writes it can make and its trigger. Changes go through
  chat.

## Options rejected

- **An expression language in data** (templates with logic, computed
  conditions). It would be a second language to eject, and the design rules out
  requiring "a complex configuration language". Branches test a step's typed
  result against literal values (0003).
- **Definitions kept on the Agent Manager.** The design keeps the library in the
  Coordinator, where a team will share it in epic 7.
- **A draft and publish step.** Enabling a version already stands between an
  agent's save and anything running.
- **Agents enabling workflows.** An agent never approves, and enabling consents
  to outside writes made as the engineer.

## Rationale

Keeping the data form a thin layer over a code API means the operator's later
code workflows reuse the same steps rather than a second implementation, and
ejecting needs no translation of semantics. Versions that never change and an
owner's explicit enabling make every run traceable to what the engineer agreed
to.
