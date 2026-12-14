---
id: 01a2718d-00bc-7885-a800-a2a2ac24ea33
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-13T22:36:35Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 2
  }
authority: instructed
needs_review: true
supersedes: []
links: []
---

## Choice

pnpm is both the package manager and the monorepo tool, through pnpm workspaces.
No task orchestrator for now.

## Options rejected

- **Nx or Turborepo.** The operator: "I don't know that something like Nx or
  Turborepo is required yet." Either can be added later by superseding this
  decision, once build times or task graphs call for one.
- **npm or Yarn workspaces.** pnpm was named outright.

## Rationale

pnpm workspaces cover linking packages and running scripts across them
(`pnpm -r`, `--filter`) without another tool to learn or configure.
