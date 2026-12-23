---
id: 01a29f39-9bf4-7cb9-9383-e291aba65f22
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T19:28:02Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0002-decision-workflow-definitions.md
  - docs/workstreams/workflows/entries/0008-decision-definitions-and-library-on-the-wire.md
  - docs/workstreams/decision-review/entries/0029-decision-guidance-at-session-start.md
  - docs/workstreams/workstream-coordinator-core/entries/0018-decision-mcp-tools.md
  - https://code.claude.com/docs/en/mcp
  - apps/agent-manager/src/WorkflowTools.ts
  - apps/agent-manager/src/KunkodoTools.ts
  - apps/agent-manager/src/AgentMcp.ts
---

## Choice

How agents write workflows, the same for Claude and Codex, where 0002 and 0008
leave it open:

- **`write_workflow`** takes a `name`, a `definition` of the trigger and the
  steps, and `basedOn`, the id and version it changes, left out for a new
  workflow. `get_workflow` gives a definition in that very form where it fits
  one answer, so it can be changed and sent back. It answers with the workflow,
  the version and the next step for the engineer. It goes by the session's mode,
  and the request says that saving runs nothing. No tool enables, disables or
  removes a workflow.
- **The whole format is in the tool,** in the description of the `definition`
  parameter: about 3,400 characters with one example. No other call is needed to
  write a definition, and there is none for a fuller schema. What it leaves out,
  such as most bounds, a refusal says.
- **The parameter is any JSON object** to the MCP server. What is wrong with it
  comes from the Coordinator's reader (0008), as a list of what to change.
  Unknown parameters beside it are refused, since a misspelled `basedOn` would
  otherwise be dropped and make a new workflow.
- **A step's mode is checked by the Agent Manager,** against the modes its
  driver for that agent has, before the Coordinator is asked. The refusal lists
  the modes. A model is not checked.
- **Each call is a save of its own,** with a new key: asking for the same again
  can be meant, as after a rename. When the Coordinator does not confirm a save,
  the answer gives a `retry`, and the same call with it is that save again, made
  once whatever has happened since. A `retry` with other arguments is refused.
  It holds what it needs, the call's id and a digest of its arguments, so
  nothing is stored for it. An answer lost between the Agent Manager and the
  agent leaves no `retry`: the same call again is then a new save, which only a
  taken name or a newer version stops.
- **What a tool answers fits what an agent is shown.** Codex 0.178.0 cuts the
  middle out of an answer over 12,000 bytes of UTF-8, measured against a local
  fake model, so the results and the refusals of the three tools have at most
  11,000 bytes of JSON. The MCP server's own errors, for a call whose parameters
  it refuses before a tool runs, are not bounded.
- **`get_workflow`** takes an `id` or a `name`, compared as the library compares
  names, and a version, the latest unless one is given. A definition that fits
  comes whole, as `definition`. A longer one comes as an `outline`: its steps
  numbered in order, each text over 200 characters cut to its start and its
  length, in pages of whole steps. One step is then read in full by its id, its
  prompt or comment in parts. An outline has a shape of its own that
  `write_workflow` refuses, so one that leaves steps out never replaces the
  workflow.
- **`list_workflows`** gives as many as fit, at most 50, in the order they were
  made, each with its id, name, latest version and times, and the id to go on
  after. A name longer than the 100 characters one can have today, as a later
  Coordinator may allow, is cut to its start with `nameLength` beside it, in
  this list and in what `get_workflow` answers, so that one row cannot pass the
  bound. An id never changes, so a workflow renamed or added between two pages
  is not missed. The Agent Manager cuts the pages from the Coordinator's whole
  list.
- **A definition is at most 60,000 characters of JSON,** not the 200,000 of
  0008: the longest prompt and the longest comment fit together, an agent can
  write it in one call, and read it in some eight answers. Modes, models and
  labels take no control characters, and an address only what one has unescaped,
  so that all of a step but its prompt or comment fits one answer.
- **Kunkodo's guidance text says nothing of workflows.** An agent writes one
  only when the engineer asks for it, and the tools' descriptions say so.

## Options rejected

- **The definition's JSON Schema as the parameter's.** It is about 6,500
  characters and still cannot say how steps relate. The MCP server would refuse
  a wrong shape itself, as a protocol error in the schema's words, before the
  reader could name every problem.
- **A tool or a resource with the full format,** and a short description that
  points to it. An agent that does not call it guesses, and one that does spends
  a turn; the format is short enough to be read at once.
- **The format in the tool's own description.** Claude Code cuts that at 4,096
  characters when a tool loads at the start, as Kunkodo's do. With when to use
  the tool, it would leave no room for another step kind.
- **Leaving a wrong mode to the run.** The engineer would enable the version and
  the run would fail at that step. The Coordinator cannot check it: it knows no
  agents.
- **A line in the guidance text,** beside the recording policy. That text is for
  what an agent does unasked. It would cost every session, and a Codex thread
  started before it would never have it.
- **A key made from the arguments,** as the other writes have, which this entry
  first chose. After a rename, creating a workflow again with the first call's
  words answered with the old save and wrote nothing. With the turn in it, the
  same happens within one turn.
- **A new key for every call, a repeat too.** A save that was made without an
  answer, and renamed before the repeat, would be made twice.
- **A key of the agent's own.** It has to think of one before anything goes
  wrong, and would use it again for another save.
- **Pages of the list by name.** A workflow renamed to an earlier name between
  two pages would be missed.
- **One selector for an id or a name.** A name can look like an id.
- **Refusing long texts in a definition** instead of an outline. A prompt of
  some thousand characters is ordinary, and a few of them pass one answer.
- **Pages from the Coordinator.** The library is small, and the list the client
  reads is whole too; it can be added without a change to the tool.
- **A search over the library.** Fifty names fit one answer.

## Rationale

A workflow is written rarely and by an agent that has never seen one, so what it
needs has to be where it is looking when it fills in the call. Everything it can
get wrong is then said in the same place, by the reader that decides. Keeping
the engineer's part, enabling, out of the tools and in every answer keeps 0002's
rule visible to the agent too.

**Known limits.** The Agent Manager's modes are this build's, so a mode that
only another version has is refused here. An engineer who lowers what their
agent shows of an answer below Codex's default can still have one cut.
