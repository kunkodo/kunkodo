---
id: 01a2911b-73f0-7c31-a845-947e93dd5465
kind: decision
workstream: 01a2911b-73ef-7454-ab5e-c4959b7f9d73
created: 2026-12-20T01:40:25Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 696232a7-9f5a-4b27-9f6c-8bc7bd020eae,
    thread: 289d0b2c-c088-40df-bb28-6fc8f6f7e928,
    turn: 2
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 01a272d0-7648-785f-b73e-977833884f29 # 0025 in repo-scaffolding, whose `.node-version` line this replaces
---

## Choice

`.node-version` pins **24.24.0**, the newest 24.x release, instead of `24`. This
replaces only the "`.node-version` is 24" line of 0025's versions item.
Everything else in 0025 stands: `engines` stays `>=24.23`, and CI still tests
the Node 24 and 26 lines.

The pin moves forward by hand, like every other version in the repository.

## Options rejected

- **Keeping `24`.** A tool manager may take any 24.x it already has to satisfy
  it. In an agent's container, mise picked 24.22.3, which is below `engines`'
  `>=24.23`, so the repository's own version file chose a Node the repository
  refuses.
- **Pinning `24.23.0`, the oldest release `engines` allows.** It would match the
  floor exactly, but nothing needs the oldest release, and a newer 24.x carries
  its fixes.
- **A range such as `>=24.23`.** It would fix the bad pick, but each machine
  could still use a different release, whatever it had installed. An exact
  version is the same everywhere.

## Rationale

The file exists to say which Node to install. An exact release that meets
`engines` says it without ambiguity, and it matches the rule that every
dependency is pinned exactly.
