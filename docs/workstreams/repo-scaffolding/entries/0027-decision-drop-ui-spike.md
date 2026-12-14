---
id: 01a274c2-2148-78ab-ad4d-4253d76c9554
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T13:33:29Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 31
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # epic 0 spike list: "A UI stress test and phone approvals"
---

## Choice

Drop the "UI stress test and phone approvals" spike from epic 0. Performance
work waits until there is a real UI to measure. Phone approvals belong to the
phone app's own epic (8).

## Options rejected

- **Running the spike as the design doc listed it.** It had no definition beyond
  its title. The measurement plan research proposed for it was judged premature
  optimization (0014's options rejected). Its one remaining concrete content,
  the Hermes and Metro checks, is deferred until the phone app is built.

## Rationale

None of the questions it could answer would change the stack decisions (0017,
0020–0025). That leaves scaffolding as epic 0's last step.
