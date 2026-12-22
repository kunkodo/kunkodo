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
  - apps/agent-manager/src/PushPointers.ts
  - https://cli.github.com/manual/gh_api
  - https://github.com/github/github-mcp-server/blob/main/pkg/github/pullrequests.go
  - https://github.com/github/github-mcp-server/blob/main/pkg/github/issues.go
---

## Choice

- Use the test-run tokenizer for both agents. A forge CLI write needs a
  completed Claude Bash result or a completed Codex shell call with exit code
  zero. In a list or pipeline, recognise one supported `gh` or `tea` creation or
  comment when its printed address identifies the item and matches the kind,
  host, and repository of the command's explicit target or checkout remote. The
  checkout defaults to origin, or the only configured remote. An address echoed
  by another command in the list, multiple forge commands, and a creation
  reporting that the item already exists leave the result ambiguous.
- Recognise `gh pr create|merge|comment|review`, `gh issue create|comment`,
  simple `gh api` REST creates, comments, submitted reviews and merges,
  `tea pulls create`, `tea issues create`, and `tea comment`. Published reviews
  count as comments. A browser action, a dry run and auto-merge requests give no
  pointer. A CLI merge needs the merge confirmation, or a silent successful call
  with an explicit merge strategy or `--admin`. A queue message gives no merge
  pointer.
- Prefer the result's compatible web address. Where the simple command and
  result identify the item, use its explicit URL, repository and number, or
  concrete REST endpoint. An endpoint with `{owner}/{repo}` needs a result
  address to supply those parts. A bare number cannot identify a repository. An
  issue comment can point to a pull request when the result names one.
- Keep the full SHA of each remote-tracking ref at prompt dispatch, under the
  session lock and before the agent receives the prompt. Migration 0016 keeps
  only the current baseline. At the boundary, read the refs again for turns with
  push candidates and clear the baseline in the boundary transaction. A
  successful or unknown-status push inside this turn can corroborate a moved
  ref. Its new SHA must be reachable from the session checkout's captured HEAD,
  or from the HEAD of a literal `git -C` in the same repository. A shell
  directory change without a resolvable absolute `-C` leaves the push ambiguous.
  Check the explicit remote against the names at the boundary. A reflog
  indicating a fetch or pull rules out a fetched commit. The worker keeps one
  pointer per distinct remote commit.
- Check reachability against a batch of recent commits, with individual ancestor
  checks for older candidates. Examine at most 50 candidate changed refs and log
  the cut. A ref reading over four million characters is unavailable.
- Read the pushed repository from `git remote get-url --push` at the boundary,
  stripping transport credentials and mapping GitHub's alternate SSH host to
  github.com. Skip single-label and IP-address SSH hosts, since shell SSH config
  can map them elsewhere. Exclude the known GitLab and Bitbucket hosts. For
  other hosts, keep 5a's Gitea recognition rule. The Manager RPC group cannot
  tell which integrations have credentials.
- Recognise the GitHub MCP tools under `github` and `github-mcp-server`:
  `create_pull_request`, `create_issue` or `issue_write` with method `create`,
  `add_issue_comment`, `merge_pull_request`, and submitted
  `pull_request_review_write` calls. Use the result's address or creation
  number, or a merge or review confirmation with the request's repository and
  number. Atlassian actions wait for step 6, when Jira links can be stored.
- The actions and their order are committed with the boundary. The worker
  handles the session's oldest turn first, observes its attachment once and
  binds that workstream before any write. An unattached session's batch is
  discarded. A move after binding is the Coordinator's to refuse. A move before
  the worker's first successful lookup means the worker sees the new attachment.
  The Manager has no historical attachment for that turn. Use the turn and the
  action's position for the write key. Retrying keeps the same workstream, key
  and action through restart and uses `FairRetries` per session.

## Options rejected

- **Require a lone command.** The review measured 73% of observed push calls
  inside lists or pipelines. This also missed almost all PR and issue creations.
  A compatible printed address can identify an unambiguous CLI result even when
  the call includes preparatory steps or trims its output.
- **Read the push's SHA and remote only from stdout.** Only 33 of 892 observed
  push outputs contained both the `To` line and a commit range. A first push, a
  quiet push and output piped to a filter can all update tracked refs without
  such a line.
- **Compare against the previous boundary and check every local branch.** This
  included refs moved by the engineer while the session was idle and commits
  pushed from a second worktree. Dispatch narrows the time window, and a
  checkout's HEAD narrows which commits can corroborate a push.
- **Resolve a bare CLI number from Git or the forge later.** A remote or
  checkout may have changed, and a later lookup could link a different item.
- **Send from inside the turn boundary.** A Coordinator outage would hold the
  session lock. Recording only a failed delivery would also leave a crash window
  before the action became durable.
- **Compare attachment and capture timestamps.** The services can keep different
  clocks. Per-session turn order and an immutable destination once bound
  preserve retries without depending on clock alignment.
- **Treat an Atlassian link as a generic issue.** Such a subscription could not
  poll Jira.

## Rationale

The dispatch and boundary reads put the ref changes in the turn's window. A push
that updates no tracking ref, such as a push to an explicit URL, remains outside
this observation. The Coordinator owns the attachment check and subscription in
the write's transaction.
