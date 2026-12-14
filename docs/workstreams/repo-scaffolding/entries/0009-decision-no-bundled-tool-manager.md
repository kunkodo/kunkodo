---
id: 01a2718d-00bd-7465-bdd3-2cb059f2db32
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

The repository does not ship a mise configuration or any other tool manager.
Developers install Node and pnpm however they like, and mise is one of those
ways.

## Options rejected

- **Committing a `mise.toml`.** The operator: "We won't provide mise directly.
  We'll let developers choose how they want to install, and mise is one path
  they can choose."

## Rationale

Contributors should not need any one tool manager. How versions get pinned in a
manager-neutral way (for example `engines`, `packageManager` or a
`.node-version` file) is left to the toolchain decisions still open in this
workstream.
