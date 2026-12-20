---
id: 01a29179-8736-79db-a979-60bd40a7db17
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T03:23:10Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 9
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/decision-review/entries/0003-decision-the-checker.md
  - docs/workstreams/decision-review/entries/0005-decision-the-inbox.md
  - docs/workstreams/decision-review/entries/0008-decision-check-entry.md
  - docs/workstreams/decision-review/entries/0017-decision-client-inbox-projection.md
---

## Choice

The checker and the inbox follow the agent's turns, not its reports. This
replaces the trigger in 0003 and the grouping in 0005; everything else in them
stands.

- **Trigger.** When an agent's turn ends and the session wrote decisions in it
  (any turn: the engineer's prompt or an event), and the checker is on, the
  Agent Manager starts a checker for that turn. `write_report` no longer starts
  one.
- **What a check covers.** The decisions the session wrote since the last turn
  that was checked, the diff since that turn's snapshot, and the tool calls
  between them. Reports written in that interval are given to the checker as the
  agent's own account, which it reads but does not trust.
- **The check entry** names the session and the turn it checks; a report is no
  longer required. 0008's shape changes to match.
- **The inbox** has one item per checked interval of a session: its decisions
  that need review, its check, and any reports written in it. Decisions not yet
  in a checked interval (the checker is off, or the turn has not ended) are
  grouped by their session's interval up to the end of the turn that wrote them,
  as 0017 groups them now under their session.

## Options rejected

- **Reports as the end of a step (as built).** In this repository a report has
  only ever been the result of research (agent-manager-core 0004 and 0016,
  repo-scaffolding 0016); a step of building ends in a commit, never a report.
  With reports as the trigger, the checker would rarely run, and the inbox would
  group decisions around research write-ups. The operator: "This is largely for
  research."
- **Reports plus a "Check now" button.** Checks on unreported work would always
  be manual.

## Rationale

Every session has turns, and a turn that wrote decisions is a natural unit of
work to check and to review, whatever the agent chose to report. The operator,
on running the checker at the end of each turn that wrote decisions: "Yeah this
is good."
