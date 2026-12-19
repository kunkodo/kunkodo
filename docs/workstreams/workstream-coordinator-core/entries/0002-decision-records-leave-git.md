---
id: 01a28c92-e3d6-7d83-ae34-65be19cc24b0
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T04:32:46Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 4
  }
authority: instructed
needs_review: true
supersedes:
  - 01a2718d-00b6-7c9b-ba64-891b672e839f # repo-scaffolding 0004, validation deferred to the importer
links:
  - docs/workstreams/README.md
  - docs/workstreams/repo-scaffolding/entries/0001-decision-markdown-layout.md
---

## Choice

The markdown records leave the repository. They were kept in git only to
bootstrap Kunkodo before it could hold them.

- This epic's own records are written as markdown, like the earlier epics', and
  merged with it, since the Coordinator cannot hold them until it exists.
- After the epic merges, the records are imported into the operator's local
  Coordinator, once, by a script run on the operator's machine. The script is
  not committed or maintained. A separate pull request then deletes
  `docs/workstreams/`.
- How the script writes into the Coordinator, and whether the old sessions'
  transcripts are imported as Kunkodo sessions, are decided in that pull
  request, before the script is written.
- The Coordinator names sessions only by their Kunkodo id; it has no kind of
  session reference that points outside Kunkodo. Each old session is to become a
  Kunkodo session with an id of its own, and the import maps the old ids in
  `session` fields to it. The `epic` field is dropped; the relative paths in
  `links` stay as they are.

This replaces repo-scaffolding 0004, which put the parser and validation in a
workstream importer built in epic 3: no maintained importer and no schema for
the markdown are built.

The old sessions' Claude Code transcripts, which Claude Code deletes after
`cleanupPeriodDays` (30 days by default), were copied with their subagents'
transcripts to `~/kunkodo-transcript-backup/` on the operator's machine.

## Options rejected

- **Keeping the markdown as the source of truth,** with the Coordinator a
  mirror. Kunkodo would show its development without holding it.
- **The Coordinator as the source of truth, exporting markdown back into the
  repository** with each pull request. The agent's recommendation, to keep the
  records in git. The operator: "we're going to delete them from git. They're
  not really supposed to be there, we just bootstrapped them there because it
  was convenient."
- **A maintained importer with validation,** as 0004 planned. It would run once:
  "we don't need to commit or maintain said script over time."
- **Old sessions kept as external references,** a T3 thread id in place of a
  Kunkodo session. The operator: "I don't want this constraint on the data
  model. Can we replace the external id with an internal one?"

## Rationale

Once the Coordinator holds the records, a copy in git is a second source of
truth that drifts. An import that runs once does not justify a parser kept in
the repository. Giving every old session a Kunkodo id keeps one kind of session
in the model, so nothing in the store or the UI has to handle sessions that
cannot be opened.
