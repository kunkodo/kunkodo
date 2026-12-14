---
id: 01a2718d-00b6-7c9b-ba64-891b672e839f
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-13T22:36:35Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 1
  }
authority: own-call
needs_review: true
supersedes: []
links: []
---

## Choice

No schema or CI check for these records yet. The parser and validation will be
written as part of the workstream importer in epic 3.

## Options rejected

- **A JSON Schema plus a CI check now.** The toolchain and the schema-library
  choice (which depends on the Effect spike) are not settled yet. Anything built
  now would probably be rewritten.

## Rationale

There are few records and they get reviewed in PRs, so mistakes are cheap to
catch by hand until the importer exists.
