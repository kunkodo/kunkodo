---
id: 01a2718d-00b3-7ceb-b0bb-ad1e023086ea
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

Record workstreams as markdown with YAML frontmatter under
`docs/workstreams/<slug>/`. Each has a `workstream.md` for the workstream object
and an `entries/` folder of numbered files, one per entry. Every record carries
a UUIDv7 `id`. Fields map one-to-one onto the design doc's workstream, entry and
decision model.

## Options rejected

- **A flat `docs/decisions/` folder (ADR style).** It records decisions but not
  the workstream that holds them, so we would not be dogfooding the workstream
  model.
- **One file per workstream with every entry inline.** Entries are immutable and
  separately addressable in the model. One file per entry keeps both properties,
  and git history shows each entry being added.
- **Sequential or slug ids.** The design requires globally unique ids that
  survive import into a Workstream Coordinator. UUIDv7 also sorts by creation
  time.

## Rationale

The point is that importing these records later should be a load, not a
translation. The operator noted that the format can be adapted as the
implementation teaches us more, and that is done by superseding this decision.
