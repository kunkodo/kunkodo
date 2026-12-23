---
id: 01a29fa3-a581-7513-8da1-bcaf6a17ea85
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T21:23:51Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 6
  }
authority: externally-informed
source_trust:
  vendor docs (Jira Cloud REST v3, `GET /rest/api/3/myself` and its scopes; the
  sources 0005 names)
needs_review: true
supersedes:
  - 01a29e15-8a35-735f-97a5-931ad2a24a7f # outside writes (0005)
links:
  - docs/workstreams/workflows/entries/0005-decision-outside-writes.md
  - docs/workstreams/evidence-pointers-jira/entries/0014-decision-jira-restated.md
  - https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-myself/#api-rest-api-3-myself-get
---

## Choice

0005 as it was, with one change: a Jira write token also has `read:jira-user`,
so that saving it can name its account. Restated whole, since a superseded
decision is superseded whole.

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
and wait as a 429 or a secondary limit says.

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
