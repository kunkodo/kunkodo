---
id: 01a2718d-00bb-7c4f-8ec2-e2ee945dedd1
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

Node.js is the JavaScript runtime for every component.

## Options rejected

- **Bun.** The operator: "Bun is not on the table."

## Rationale

Electron and Expo both run on Node-compatible tooling, so a single runtime
across components avoids a split toolchain.
