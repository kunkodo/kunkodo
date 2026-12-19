---
id: 01a29030-3ad2-7ad5-812b-8315c35d91fb
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T21:23:29Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workstream-coordinator-core/entries/0002-decision-records-leave-git.md
  - docs/workstreams/repo-scaffolding/entries/0005-decision-recording-chat-approvals.md
---

## Choice

Epic 4's own records are markdown in `docs/workstreams/decision-review/`, in the
format of repo-scaffolding 0001 to 0005, and merge with epic 4. The one-off
import that workstream-coordinator-core 0002 describes runs later, as a cleanup,
and covers this folder with the rest. The operator's verdicts given in chat are
transcribed as review entries under repo-scaffolding 0005.

## Options rejected

- **Running the import first and recording epic 4 in the operator's
  Coordinator.** The import has not run, and this session is not a Kunkodo
  session: an agent writes to the Coordinator only through a Kunkodo session's
  MCP server (workstream-coordinator-core 0003), so the agent building epic 4
  has no way to record there.
- **Folding the import into epic 4.** It is its own piece of work, with its own
  open questions (how the script writes, references across workstreams, the old
  transcripts), and nothing in epic 4 waits on it. The operator: "We'll do that
  as a cleanup later."

## Rationale

0002 moved the records out of git once the Coordinator could hold them, and left
epic 3's in markdown because it could not yet. Epic 4 is in the same place until
the import runs, so its records follow epic 3's, and one import carries both.
