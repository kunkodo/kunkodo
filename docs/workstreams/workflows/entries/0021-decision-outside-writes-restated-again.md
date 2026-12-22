---
id: 01a2a028-8baf-73ab-ad37-83393f2e4a32
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T23:49:01Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 7
  }
authority: externally-informed
source_trust:
  vendor docs (GitHub's REST rate-limit and best-practice pages; the sources
  0005 and 0017 name)
needs_review: true
supersedes:
  - 01a29fa3-a581-7513-8da1-bcaf6a17ea85 # outside writes, restated (0017)
links:
  - docs/workstreams/workflows/entries/0017-decision-outside-writes-restated.md
  - docs/workstreams/workflows/entries/0016-decision-delivering-outside-writes.md
  - https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
---

## Choice

0017 as it was, with one change: a write waits on a rate limit for at most 15
minutes at a time. Restated whole, since a superseded decision is superseded
whole. 0017 restated 0005 with `read:jira-user` added to a Jira write token.

A workflow's write step makes one of these writes, to the item its trigger is
about or to an item linked from the workstream by its address:

- **A comment** on a pull request, an issue or a Jira issue. Its text is the
  step's literal text or an earlier agent step's last message.
- **Labels added or removed** on a pull request or an issue.
- **Closing or reopening** a pull request or an issue.
- **A Jira transition,** named by the status it moves to; the transition is
  looked up on the issue each time, never by a fixed id.

No merges and no opening pull requests or issues: agents already do those with
their own tools, and pointer entries record them.

**As the engineer, from their machine.** The Agent Manager keeps write tokens of
its own, per host, in a private file, set and removed from the Integrations page
and never given to agents. The Coordinator's tokens stay read-only
(events-integrations 0011, evidence-pointers-jira 0014). The scopes:

- **GitHub:** a fine-grained token with Issues and Pull requests read and write.
- **Gitea:** `write:issue` and `read:user`.
- **Jira Cloud:** a scoped API token with `write:jira-work`, `read:jira-work`
  and `read:jira-user`, with the account's email, through Atlassian's gateway as
  0014 reads; the Agent Manager is given the Jira sites the Coordinator knows.

When a token is saved, its account is identified, which catches a wrong token at
once and names the account the writes are made as (GitHub's and Gitea's `/user`,
Jira's `/myself`, which needs `read:jira-user`). Its permissions are not checked
up front: GitHub cannot list a fine-grained token's, and Gitea can only from
1.27. A missing permission fails the step with a reason in plain words.

**Safe to retry.** None of these APIs takes an idempotency key, so every write
reads the item first: a comment carries a hidden marker naming the run and step
and is not posted again if the marker is there; a label already added or
removed, a state already reached and a Jira status already reached are left as
they are. Writes go one at a time per host, at least a second apart on GitHub,
and wait as a 429 or a secondary limit says, **for at most 15 minutes at a
time**: a limit that resets later than that, or a third refusal, fails the step
with a reason saying when the limit resets, and the run can be started again
then.

**In the record and in the engineer's control.** Each comment ends with a short
line saying it was posted by the Kunkodo workflow on the engineer's behalf. Each
write is recorded as a pointer entry on the workstream, marked as the workflow's
run, and shown on the run. Enabling a version is consent to the writes it lists
(0002).

For tests, the loopback origins of events-integrations 0016 reach the Agent
Manager's writes too, and the fake providers accept writes.

## Options rejected

- **Widening the Coordinator's tokens to write.** Simpler for one engineer, but
  in epic 7 the Coordinator is shared and its token is no one engineer's; the
  design has writes made as the engineer whose Agent Manager did the work.
- **Checking a token's write permission when it is saved.** No dependable way
  exists on GitHub or older Gitea; Jira's `mypermissions` answers per project,
  not for a scoped token's scopes.
- **A confirmation before each write.** That is a gate (0001); the engineer
  consents when enabling a version.
- **Waiting as long as the forge says** (0017 as approved). GitHub's primary
  limit, shared with the engineer's own `gh` and agents, can reset up to an hour
  away, and a run would hold its write step waiting that long; a wait the forge
  sets far ahead (one review saw `Retry-After: 999999999`) would hold it for
  good. The operator, offered 15 minutes or an hour: "15min is fine".
- **Jira's two scopes of 0005 as approved, with no account check for Jira.** A
  token made exactly as 0005 said is refused by `/myself`, which Atlassian
  documents as needing `read:jira-user`; skipping the check would leave a wrong
  Jira token unknown until a workflow's first write, and the account behind the
  writes unnamed. The Coordinator's Jira token already has the scope
  (evidence-pointers-jira 0014). The operator, on adding it: "This is fine."

## Rationale

The writes the design names, "move linked ticket to X status", and the ones a
workflow needs to tell an outside system what happened, are a comment, labels,
state and a transition. Keeping write tokens on the engineer's own Agent Manager
keeps writes theirs once the Coordinator is shared, and reading before every
write makes a retried step harmless.
