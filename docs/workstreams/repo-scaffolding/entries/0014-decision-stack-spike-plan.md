---
id: 01a27205-9432-79e8-b729-c6229ff7b6a8
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T00:48:17Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 11
  }
authority: own-call
needs_review: true
supersedes: []
links: []
---

## Choice

Answer "Effect versus alternatives" with one comparison spike. The spike's
question is whether coding agents can write good code for us in each stack,
given scaffolding.

- **The vehicle.** One slice of the Agent Manager: supervise a single Claude
  Agent SDK session. Start it, stream its events to a consumer, cancel it
  mid-turn, let a running turn finish on shutdown, and leave no orphaned
  processes.
- **The two builds:**
  - Effect 4.2 with Effect Schema.
  - A composed stack: Zod, AbortSignal and `await using`, with
    `@railway-effects` for errors.
- **The method.** Both builds run the same acceptance suite, written first. We
  compare whether the tests pass, how many review rounds each needs before it's
  correct, mistakes with the library's API, and the operator's read of the code.
- **The rules.** Each build is written by a fresh subagent in its own branch and
  worktree, under white-room rules:
  - no T3 Code source or docs;
  - nothing from `~/.t3` outside its own worktree;
  - none of the research context from this workstream.

  The Effect build gets an AGENTS.md file and a local checkout of Effect's own
  repository. The composed build gets an equivalent AGENTS.md file.

- **Where results go.** Neither build is merged. The results, plus the research
  done so far, go into a report entry, and a decision on the stack follows it.

The other facets don't need the spike:

- **Typed errors and code sharing across runtimes** follow from the stack
  choice: Effect Schema and Effect's error model, or Zod with React and
  TanStack.
- **Stability and churn** are not a criterion. The operator accepts running near
  the edge, with scaffolding to support it.
- **Storage topology** gets a research-based decision.
- **The durable workflow engine** is decided by reasoning once the stack is
  chosen. Workflow definitions are data, so we write the interpreter either way.
  The engine is only the durability layer underneath it.

## Options rejected

- **A go/no-go spike on Effect alone.** The agent proposed it. The operator
  chose a comparison.
- **One spike per facet, including performance measurement.** That was premature
  and spread too wide. The operator asked to agree on the facets first and spike
  only what research and reasoning can't settle.
- **Effection as a third option.** It doesn't depend on Effect, and it interests
  the operator only as a layer on top of Effect.
- **Giving the builds T3 Code as a reference.** The operator: "DO NOT DO THIS.
  White room these implementations."

## Rationale

How well agents write each stack is the one thing research can't tell us, and
most of Kunkodo will be written by agents. Process control is the part of the
Agent Manager where the stacks differ most, so it's the vehicle that tests that
question hardest.
