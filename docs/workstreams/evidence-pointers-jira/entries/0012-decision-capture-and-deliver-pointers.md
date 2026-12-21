---
id: 01a29ad2-6a5c-78dc-813a-dcc3bc4436f1
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T22:56:50Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/evidence-pointers-jira/entries/0004-decision-pointer-entries.md
  - docs/workstreams/evidence-pointers-jira/entries/0007-decision-evidence-and-pointers-on-the-wire.md
  - apps/agent-manager/src/PointerActions.ts
  - apps/agent-manager/src/Pointers.ts
  - https://cli.github.com/manual/gh_api
  - https://github.com/github/github-mcp-server/blob/main/pkg/github/pullrequests.go
  - https://github.com/github/github-mcp-server/blob/main/pkg/github/issues.go
---

## Choice

- Read one successful command per shell call, with utility prefixes and leading
  `cd … &&` understood by the same tokenizer as test runs. Codex needs a
  completed call and exit code zero. Claude needs a completed Bash result with
  its output. Grouped commands and pipelines can hide which command succeeded,
  so they wait for finer per-command observations.
- Recognise `gh pr create|merge|comment|review`, `gh issue create|comment`,
  simple `gh api` REST creates, comments, submitted reviews and merges,
  `tea pulls create`, `tea issues create`, `tea comment`, and `git push`.
  Published reviews count as comments. A dry run, pending review, setting
  auto-merge, or joining a merge queue does not establish an action.
- Take the item from a compatible web address in the result. When that is
  absent, an explicit item URL, a GitHub CLI repository-and-number pair from the
  request and output, or a known REST endpoint and result can identify it. A
  bare number cannot identify a repository. A push records each distinct commit
  in the remote's update lines, using the new SHA.
- Recognise the GitHub MCP tools under `github` and `github-mcp-server`:
  `create_pull_request`, `create_issue` or `issue_write` with method `create`,
  `add_issue_comment`, `merge_pull_request`, and submitted
  `pull_request_review_write` calls. Read the tool result's address or creation
  number. A confirmed merge or review can name its PR by the request's owner,
  repository and number. Atlassian's `createJiraIssue` and
  `addCommentToJiraIssue` wait for step 6, when the Coordinator can recognise
  and store Jira links.
- Keep actions in log order with the turn boundary in SQLite (migration 0016).
  The delivery worker checks that the current attachment existed at capture,
  fixes that workstream before sending, and writes with a key made from the turn
  and the action's position. It advances after a confirmed write or definite
  refusal. An unconfirmed write keeps the exact destination, key, and action
  through restart. Each session's oldest action has its own retry backoff
  through `FairRetries`.

## Options rejected

- **Resolve numbers through Git or the forge later.** A remote or checkout can
  change after the tool call. A later answer could associate the action with
  another repository, and each lookup would add a failure path.
- **Send from inside the turn boundary.** A Coordinator outage would hold the
  session lock, and recording only a retry after a failed send would leave a
  crash window before that retry was durable.
- **Choose the session's latest workstream on every retry.** A lost reply can
  follow a committed write. A retry must name the same workstream and a later
  attachment must not receive an older turn's actions.
- **Treat an Atlassian link as a generic issue.** The resulting subscription
  would name a forge the Coordinator cannot poll as Jira.

## Rationale

Session transcripts already supply the same inputs for both agents. The boundary
keeps what the Manager observed, and the Coordinator's dedicated write still
owns the checks and subscription in its transaction.
