# Workstreams

Until Kunkodo can host its own development, its workstreams live here as
markdown. The format follows the workstream and entry model in
[the design doc](../ideas/kunkodo.md), so the records can later be imported into
a Workstream Coordinator rather than translated.

The authoritative rules are the record-format decision entries in
[repo-scaffolding](repo-scaffolding/) (0001–0005). This page is a reader's
summary and gives way to them where the two differ.

## Layout

```
docs/workstreams/
  <slug>/
    workstream.md          # the workstream object: title, brief, stage, links
    entries/
      0001-<kind>-<slug>.md
```

`workstream.md` is the workstream object itself and may be edited (stage, links,
sessions). Entries are immutable: once merged, an entry file is never changed.
Corrections and status changes are new entries.

## Common entry frontmatter

```yaml
id: <UUIDv7>
kind: decision | review | report | note
workstream: <workstream id>
created: <ISO 8601 UTC>
author: { type: person | agent, name: <name> }
session: { id: <agent session id>, thread: <T3 thread id>, turn: <n> }
```

## Kinds

- **decision**: body sections **Choice**, **Options rejected**, **Rationale**.
  Extra frontmatter: `authority` (`instructed`, `externally-informed` or
  `own-call`), `source_trust` when externally informed, `needs_review`,
  `supersedes: [ids]` and `links`.
- **review**: a person's verdict on one or more decisions. Extra frontmatter:
  `verdict` (`approve` or `dispute`), `targets: [ids]`, and `recorded_by` when
  an agent transcribes a verdict given in chat.
- **report**: what a session or spike did and found.
- **note**: anything else worth keeping.

## Derived state

Nothing below is written down. It is computed from the entries:

- A decision's **status** is `declared` until a review targets it. `approve`
  makes it `approved` and `dispute` makes it `disputed`. A later decision that
  lists it in `supersedes` makes it `superseded`.
- **superseded_by** is the reverse of `supersedes`.
- **needs_review** clears when a person's review targets the decision.
