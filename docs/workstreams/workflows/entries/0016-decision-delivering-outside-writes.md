---
id: 01a29f97-49d0-704f-a19f-296c1a8883e4
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T21:10:21Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: externally-informed
source_trust:
  Jira's ADF and REST v3 documentation, Gitea's v1.26.3 API routes and issue
  handlers, and GitHub REST's issue and pull request API descriptions
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0017-decision-outside-writes-restated.md
  - docs/workstreams/workflows/entries/0010-decision-run-pointers.md
  - docs/workstreams/workflows/entries/0011-decision-agent-manager-runs.md
  - https://developer.atlassian.com/cloud/jira/platform/apis/document/marks/link/
  - https://github.com/go-gitea/gitea/blob/v1.26.3/routers/api/v1/repo/issue.go
---

## Choice

- The Agent Manager stores one write token per host in its own
  `forge-write-tokens.json`, using whole-file private writes. The client group
  can set, remove and list write tokens. The set call checks the account with
  the scopes in 0017 and answers with the provider, host and login. The list has
  those same fields.
- **A Jira write token is saved only for the site its host is.** Atlassian's
  gateway takes a token for whichever site the cloudId names, and `/myself` says
  only whose token it is. So the cloudId always comes from the site's own
  `/_edge/tenant_info`, read at the configured host. A cloudId given with the
  token has to be the same one. When the site does not answer, or answers with
  another, the token is refused (`cloud_id_unverified`) in words that say so,
  and nothing is kept. The form for write tokens asks for no cloudId.
- The Coordinator's manager group lists Jira hosts through `ListJiraSites`. The
  Agent Manager reads the list when it admits an enablement version and when it
  first resolves a write target. It also reads it as a turn ends whose agent
  called Atlassian's MCP server, so that an issue made or commented on at an
  added site becomes a pointer entry, for Claude and Codex alike. That wait is
  at most three seconds, and without an answer the sites last read count.
  `IsWorkflowItemLinked` checks an explicit address against the workstream's
  current items using its canonical address. A step iteration pins the item it
  was allowed to write.
- Jira's marker is the fragment in a link mark on a zero-width text node at the
  start of the ADF document. The link targets the same issue. The Coordinator
  turns this fragment into the same leading Markdown comment marker GitHub and
  Gitea use. The Agent Manager can match that marker in an event or read it
  directly from the first ADF node. The text and attribution fit within the
  workflow comment limit.
- Gitea uses the issue route for pull-request state, as the issue handler
  handles both and the pull route needs repository scope. It reads the
  repository's labels before adding them by ID. Each mutation gets a pointer
  under the run, step and iteration. A label named `.` or `..` is refused when a
  definition is read, and again before any request: a URL drops such a segment,
  encoded or not, and GitHub's DELETE for one label would address them all. A
  batch adding labels is one mutation, and each removal is a mutation of its
  own. An already satisfied action has no pointer. The run view can use the
  workstream feed's workflow pointers.
- The Agent Manager records a mutation and any state-change receipt in SQLite
  immediately before sending it. A connection failure before sending or an
  explicit rate refusal clears both. The next send records them again. A rate
  refusal can be retried twice. Waits release the host permit, and a deadline
  more than 15 minutes away gives a refusal that names when the limit resets.
  GitHub mutations are spaced from the previous answer. Token settings use their
  own file permit.
- What a host asked for holds through a restart. SQLite keeps each host's
  deadline and when GitHub takes the next mutation, written as the answer comes,
  and how often each step was refused, so that a restart neither sends early nor
  starts the count again. A deadline is held for a day at most, since one years
  away, which a single wrong header can set, would now stop that host's writes
  for good.
- After an ambiguous reply, the run and step show `confirming`. The step reads
  for positive confirmation on capped backoff for up to one hour from sending,
  including across restart. This limit belongs to the mutation whose reply was
  lost. Confirming that mutation returns the run and step to `running` for any
  remaining writes. After an hour without confirmation, the step fails with the
  item's address so the engineer can check it. A missing comment marker never
  authorizes another post.
- Cancelling interrupts the run's current writer. A recorded cancel request
  survives restart. Before settling cancellation, Kunkodo tries one read-back of
  an unconfirmed write with a 15-second budget. It keeps the pointer if that
  read confirms the write. If it is still unconfirmed, the cancelled run gives
  the item to check. A confirmed mutation's pointer payload stays in SQLite
  until the Coordinator settles it, with the same key for every attempt. The
  pointer worker can deliver it after restart or cancellation.
- Literal comments can hold 29,500 UTF-16 units. The rendered comment budget
  leaves room for the longest marker and footer. Truncated agent messages have a
  visible `(cut)` line within their bound.

## Options rejected

- HTML comments as Jira paragraph text would show the marker to readers. An ADF
  link fragment preserves the marker with no visible text of its own.
- Using the token list from the Agent Manager to recognise Jira sites would let
  that machine disagree with the Coordinator about the same address.
- Taking the engineer's word for a write token's cloudId when the site does not
  say it, as the Coordinator's read token does. A wrong one reads wrong there;
  here a comment went to another tenant's `OPS-4` while its pointer named the
  linked site's (the whole branch's review). A site that cannot be asked for its
  cloudId has to be asked again later.
- Repeating a mutation after a single reading that showed its effect absent
  could duplicate a comment if the provider finished the first request after
  answering the read.
- Waiting forever leaves the step running if the target never confirms the
  change. Failing immediately could tell the engineer a write failed before the
  provider made its effect visible.

## Rationale

The same pinned iteration identifies the effect at the provider and the pointer
in the workstream. Separate write credentials keep the Coordinator read-only.
The Coordinator owns item recognition while the Agent Manager holds the ability
to write and the record needed to recover a lost reply.
