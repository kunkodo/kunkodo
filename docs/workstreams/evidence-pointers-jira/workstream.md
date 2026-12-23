---
id: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
title: Evidence, stale, pointers and Jira
stage: active
epic: 5b # temporary convention; epics are not part of the Kunkodo model
links:
  - ../events-integrations/workstream.md
  - ../decision-review/workstream.md
  - ../workstream-coordinator-core/workstream.md
  - ../client/workstream.md
  - ../agent-manager-core/workstream.md
sessions:
  - id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884"
---

Epic 5b: a decision carries the evidence of the turn that wrote it, the engineer
hears when approved work is upended, and an agent's outside actions are in the
record (design doc, "Decisions and review" and "Integrations"), on epic 5a's
events and integrations. Today a decision says what was chosen but not what the
turn did; after this epic the Agent Manager records each such turn's commits,
diff, test runs and transcript span, the checker judges whether a later turn
upended an approved decision, the pull requests, pushes and comments an agent
made are entries the session follows, and Jira issues join GitHub's and Gitea's.

The epic runs as 5a did: the agent works through it without stopping for
sign-off, records each decision as it makes it, and the operator reviews the
decisions and the implementation together at the end. The work is pushed as it
goes, in a draft pull request on top of 5a's, and the epic ends with the pull
request ready for review, CI passing and the Chromatic build for the final
commit finished with nothing broken. The records stay markdown in this folder.

Settled at the start, and approved in 0006:

- **Scope.** Evidence, then stale, pointer entries, Jira Cloud and the client;
  no ref in the engineer's repository; the transcript span kept as evidence;
  handoff entries dropped, as finding was; three leftovers from the backlogs.
  Supersedes events-integrations 0001, restating 5a's part: 0001, superseded by
  workflows 0001, which restates it and moves gates to that workstream's
  backlog.
- **Evidence.** A snapshot at the end of every turn with HEAD's commit; an
  `evidence` entry per turn that wrote decisions, with its commits, capped diff,
  test runs and transcript span, written by the Agent Manager: 0002.
- **Stale.** The checker judges whether a turn that touched an approved
  decision's files upended it; the status and a review reason from its verdict,
  cleared by a person; a `decision_stale` event to followers; a notice to the
  working agent in its next prompt: 0003.
- **Pointer entries.** Pull requests and issues opened, pushes, comments and
  merges, from shell calls and known MCP servers with one recogniser for both
  agents; written by the Agent Manager; the item followed by the session: 0004.
- **Jira.** Cloud, read only: a scoped API token and email per site through
  Atlassian's gateway; `*.atlassian.net` and added sites recognised; one JQL
  poll per site; trust by account id and Edit Issues: 0005, superseded by 0014.

Recorded as the epic goes, for the operator's review at the end:

- **Evidence and pointers on the wire.** Two manager calls with closed inputs;
  authored as the session's agent; the turn in the body; the project as the
  Agent Manager's id; one evidence entry per turn, listing every decision of the
  turn and, apart, late ones no evidence lists yet, each decision in one entry
  ever; one `cut` flag and bounds that keep the largest entry in one change; the
  item of a pointer to what the session opened or commented on followed in its
  write's transaction, a push's or a merge's only polled; the polled items kept
  with each write (migration 0005): 0007.
- **Stale verdicts in the store.** An optional `stale` list in the check; only
  on decisions approved at the write and not written by the checked session in
  the checked turn or later, read strictly; `upended` makes an approved decision
  stale, an unknown verdict nothing; an agent superseding a stale decision
  reopens review; the `decision_stale` event and its element: 0008.

- **Capture and delivery.** Local boundaries for ordinary sessions, an ordered
  and durable evidence worker with exact retries, and partial evidence when Git
  objects are unavailable (migration 0014): 0009.
- **Stale in the Agent Manager.** The touches decided at the boundary, in its
  transaction, from the Agent Manager's own boundaries that evidenced decisions
  and the files their turns changed; the checker's setting there; each touch
  judged in its own workstream by the evidence entry it touched, waiting until
  that is written; `write_check`'s verdicts only on what the checker was given,
  a refused one left out; failing checks and evidence retried for their session
  alone (migration 0015): 0010.
- **The stale notice.** In the manager's context of the next prompt, queued ones
  included, as the restart notice, for both agents; filtered as that prompt is
  handed over, waiting 3 seconds, and kept for the prompt after without an
  answer; one `kunkodo-touched-decision` element per decision; dropped once the
  agent has the prompt; no event and no trust: 0011.

- **Capture and delivery of pointers.** Shared parsing recognises shell and
  GitHub MCP writes, including unambiguous output in lists. A push needs a
  matching call, a ref moved since dispatch and a commit reachable from the
  checkout's HEAD. The boundary discards the dispatch baseline and keeps the
  actions. The delivery worker binds the attachment in turn order and retries
  each session alone (migration 0016): 0012.

- **Jira in the Coordinator.** An issue as a forge item of today's shape, its
  project's key and number at `https://<host>/browse/KEY-N`; added sites the
  hosts of Jira tokens, recognised by the Coordinator at each write and never
  retroactively, and a kept item read back by its exact address; a host one
  provider's; the cloudId from `tenant_info` or given, and with the email never
  answered; one search per 100 keys, each issue updated since its kept reading's
  search, in relative minutes, and an issue whose batch failed read alone in
  turn; status changes by name through `forge_state_changed`; the response cache
  dropping items no longer polled; Atlassian MCP pointers at atlassian.net
  only: 0013.

- **Client evidence and stale groups.** Evidence indexed by decision, with the
  transcript target determined by the local session list; stale reviews grouped
  by the turn that upended them; recorded pointer metadata and added Jira site
  recognition from the existing feeds: 0015.

- **Screens for evidence, stale, pointers and Jira.** A decision's evidence
  folded under one summary line, with cut and late said apart and "Open in
  session" at the turn's first row where this machine has the session; the stale
  reason by its turn and session; stale deliveries apart from the engineer's;
  pointer cards after the tool call they were read from; Jira items by key with
  their status; a provider chosen for a host that does not name one, and the
  token form's draft keyed by host and provider; the email cleared once saved;
  "Catching up" as a status, by the Coordinator's mark; stored link kinds kept;
  Detect and Follow waiting for the sites: 0016.

- **Evidence outlined for agents.** `get_workstream` gives evidence without its
  patch and its files' hunks, keeping the decisions, commits, files with their
  counts, test runs, `cut` and the span; no other agent-facing read carries
  evidence; the checker's touched files named ten to a decision: 0017,
  superseded by [workflows](../workflows/workstream.md) 0024, which restates it
  with the answer in pages.

Settled with the operator during the epic:

- **Jira, restated.** 0005 as it was, with an outside author vouched for when
  Jira says they can be assigned issues in the project, a check an ordinary
  token can make, instead of the Edit Issues search, which needs admin rights.
  The operator: "An agent should not need admin rights to complete its basic
  functionality." Supersedes 0005; for review at the end: 0014.

## Steps

1. **Records and housekeeping:** these records; decision-review's "Snapshots
   that git prunes" closed and events-integrations' account of 5b pointed here;
   the shared brief for the subagents; the draft pull request.
2. **Protocol and store:** the `evidence` and `pointer` entry kinds and the
   Agent Manager's calls to write them; the checker's stale verdicts in the
   check entry; `stale` in `deriveDecisionStates`, `DecisionStatus` and the
   review reasons, and the MCP tools' output; the `decision_stale` event routed
   to followers; the items a decision or pointer links kept with its write and
   followed from it; the Coordinator migration 0005.
3. **Evidence in the Agent Manager,** for Claude and Codex: a snapshot at every
   turn end with HEAD's commit, apart from the checker's setting; the commits,
   capped diff, test runs and transcript span written as the turn's evidence;
   the Agent Manager migration 0014; Codex's exit code in the checker's input.
4. **Stale in the Agent Manager,** for Claude and Codex: the checker started for
   a turn that touched an approved decision's files, given those decisions and
   recording a verdict on each; the notice to the working agent in the session's
   next prompt.
5. **Pointer entries in the Agent Manager,** for Claude and Codex: the
   recogniser over shell calls and known MCP servers, the entries written, and
   the session following what it opened or commented on.
6. **Jira in the Coordinator:** a provider that is not a forge (string account
   ids, an email with the token, Basic auth, a cloudId); recognising Jira
   addresses and added sites; the JQL poll and its events; trust from who can be
   assigned issues (0014); the response cache dropping items no longer polled;
   fakes and the loopback origin for tests.
7. **Client layer:** evidence, stale, pointer entries and Jira from the feeds;
   the stale item in the inbox; adding a Jira site.
8. **The UI:** the decision card's evidence; the stale status and what upended
   it; the inbox's stale item; pointer entries in the log and the chat; Jira on
   the Integrations page, in links and in event cards; a story for every state.
   The link editor's Detect and the session follow form use the client Jira
   sites and show when recognition depends on the first read (0015).
9. **Finish:** live runs of evidence, a stale verdict, the notice and a pointer
   entry for both agents; end-to-end tests against fake providers, Jira
   included; a review of the whole branch; the pull request ready, CI passing
   and the Chromatic build finished with nothing broken.

Each service's version is raised once for the epic: the Agent Manager from 0.8.0
to 0.9.0, the Coordinator from 0.6.0 to 0.7.0.

## Backlog

- **Evidence for a turn with over 100 decisions.** The Coordinator refuses it as
  incomplete (0007); the Agent Manager logs it, and the turn's decisions have no
  evidence.

- **Turn capture latency.** Every ordinary turn can hold the session lock for
  its Git snapshot, including unattached sessions. Review measured about 0.1 s
  here with 825 files and 2.2–5.5 s in a 160 MB fixture with 40,000 files. Each
  snapshot rehashes files through a fresh index and can write loose Git objects.
  Reusing an index per session could rehash only changed files. The
  capturing-state backlog in decision-review applies to these turns too (0009).
- **Late decisions with no later boundary.** A decision committed after capture
  stays pending if its session never ends another turn (0009).
- **Claude hook denials without a structured signal.** A PreToolUse hook can
  deny a call before the permission callback or a denial frame. The Manager uses
  the turn's permission-denials list when it contains the tool-use ID. A hook
  denial omitted from all of those signals looks like a tool error (0009).
- **Stale reads the whole log.** A checker or a prompt with touches reads the
  workstream's every entry to know which touched decisions are still approved; a
  Coordinator query by decision would cost less in a long workstream (0010).
- **A touch waits on its evidence.** A touch is judged, and named in a notice,
  only once the touched boundary's evidence is written; evidence the Coordinator
  keeps failing for, short of a definite refusal, keeps that touch unjudged and
  untold. It holds no other check (0010).
- **A notice given twice.** A prompt the agent took but did not confirm in time
  leaves its stale notice for the next prompt as well (0011).
- **A moved Jira issue.** Its old key still finds it, but the search answers
  with the new key, which Kunkodo does not match: the item reads as unchanged
  until it is linked by its new address (0013).
- **A cloudId given by the engineer** is not checked to be the site's; a wrong
  one reads another site's issues by the same keys (0013).
- ~~**Added Jira sites in the Agent Manager.** An agent's Atlassian MCP pointer
  to an issue at an added site waits until the Manager is given the sites
  (0013). The client can read the sites from the integrations listing (0015).~~
  Done in workflows 0016: the Agent Manager asks the Coordinator for them.
- **Pointers whose call is not in the transcript.** The chat shows them at its
  end, not at their turn: the transcript does not number turns (0016).
- **The checker's findings not told, in the inbox.** "Agents not told yet" lists
  the engineer's disputes and supersedes only; a stale event not delivered is
  shown on its decision and its session's bar (0016).
- **A turn's end in the transcript.** "Open in session" opens the turn at its
  first row; the span's end is not marked (0016).
- **Test calls the recogniser still misses.** A test inside a double-quoted
  `"$(…)"`, a word split at `${VAR}` (read as a group boundary), and prefixes it
  does not know, such as `taskset` and `setsid` (0009).
- **Intermittent Codex live evidence call.** The first full live run saw a tool
  call outside the expected set on the decision-writing turn. The journey passed
  on rerun. The first failure recorded only the mismatch, so the tool could not
  be identified. Future failures record known tool names and whether the input
  matched an expected call, without printing arguments. It failed once more
  (whole-branch fixes, `762ebcf`): Codex's first request was for
  `mcp__kunkodo__write_decision`, before the test command the turn asks for
  first, so either it ran them out of order or the command ran without asking.
  It passed on the next run on the same code. Make the turn's order not matter,
  or ask for one call per turn.
- **Two more intermittent Codex live tests (Codex 0.178.0, Linux).** In the same
  full run, "asks one question and receives the answer" (already intermittent in
  decision-review's records) and "read-only: an edit needs approval" (no
  permission request) failed once each. Both passed in step 9's full run and on
  an immediate rerun on the same code, and neither exercises code this epic
  changed beyond the shared `cancelled` status.

- **Follow pushed commits' checks too?** A session follows only what it opened
  or commented on (0004, 0007): a push's commit is polled, but what happens to
  it, such as its checks, does not reach the session that pushed it.
- ~~**`get_workstream` reads the whole log.** Evidence is outlined (0017), but
  an agent still gets every entry of a long workstream in one answer; a page or
  a filter by kind would bound it.~~ Done in workflows 0024: it answers in
  pages, each as much as an agent is shown.

## Left to later epics

- **Epic 6,** in [workflows](../workflows/workstream.md): what a workflow does
  with an event; writes to outside systems, Jira's included. Its kickoff
  superseded 0001 and moved gates an outside reply can satisfy to its backlog
  (workflows 0001).
- **Epic 7,** in [team-coordinator](../team-coordinator/workstream.md): routing
  events to another machine's Agent Manager (team-coordinator 0004) and the
  transcripts a span points into, on the Coordinator (team-coordinator 0005).
  Webhooks, stale found by another machine's sessions and opening a span from
  another machine moved to its backlog (team-coordinator 0001).
- **Jira Data Center:** personal access tokens, `/rest/api/2`, sites under a
  path (0005).
- **An inline diff viewer** for a decision's evidence (0001).
- **GitLab's merge requests,** recognised and read (events-integrations 0001).

- **More pointer sources.** Attribute actions in ambiguous shell lists or
  background jobs and resolve output that gives only an item number. Cover other
  MCP aliases and GraphQL mutations with known result shapes (0012).
- **Pushes without tracking refs.** Cover a push that does not update a
  remote-tracking ref, such as `git push <url> branch`. A push in another
  repository needs that repository's earlier ref baseline (0012).
- **Other push forms.** Resolve a non-literal directory change such as
  `cd "$ROOT"`, multiple push URLs, and SSH hosts that could be aliases.
  Separate a push from an intervening push and fetch in the same turn, and
  recognise a successful push followed by a failure in the list (0012).
- **Pushes outside the boundary HEAD.** Cover an explicitly pushed branch
  outside the checkout's current history, a push followed by a checkout switch,
  and a push followed by an amend. Attribute HEAD movements using each
  worktree's own history before considering shared local branch refs (0012).
- **Push attribution across worktrees and restarts.** A restart mid-turn
  stretches the ref window until recovery. A concurrent worktree can push an
  ancestor of the session's checkout HEAD and receive the session's pointer
  (0012).
- **Same-repository addresses in shell lists.** A different command in a
  successful list can print an address for the expected repository and kind
  after the actual forge command failed. Per-command results would distinguish
  those cases (0012).
- **Credentials for inferred push hosts.** Let the Manager check whether the
  engineer configured an integration for an inferred non-GitHub push host. The
  Manager group does not expose this today (0012).
- **Attachments at a past boundary.** The Manager can bind the current
  attachment when it first delivers the turn. A Coordinator attachment history
  with an ordering shared by both services would resolve moves that happen
  between capture and that first lookup (0012).
