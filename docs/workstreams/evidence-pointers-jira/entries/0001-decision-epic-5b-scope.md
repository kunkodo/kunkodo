---
id: 01a29999-ba48-76ff-b40d-04154ecce454
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T17:15:18Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes:
  - 01a29450-409e-75ec-ba69-b12d6fc8a781 # events-integrations 0001, epic 5 scope
links:
  - docs/ideas/kunkodo.md # "Decisions and review", "Integrations"
  - docs/workstreams/events-integrations/entries/0001-decision-epic-5-scope.md
  - docs/workstreams/decision-review/entries/0001-decision-epic-4-scope.md
  - docs/workstreams/decision-review/entries/0011-decision-checker-input.md
  - docs/workstreams/events-integrations/workstream.md # "Backlog"
  - docs/workstreams/decision-review/workstream.md # "Backlog"
---

## Choice

Epic 5 stays split in two, as events-integrations 0001 set out, and 5b's part
changes. Restated whole, since a superseded decision is superseded whole.

**Epic 5a** (events-integrations, pull request #8), as 0001 set it:

- **Subscriptions,** kept by the Coordinator, registered by agents and by the
  engineer on a session's behalf.
- **Events through the Coordinator:** the Agent Manager holds a connection open
  to it, with a cursor it keeps, and delivers its sessions' events itself; the
  dispute and supersede events move onto this path.
- **GitHub, then Gitea:** the Coordinator polls the items that links point to,
  keeps their title and state, and turns their changes into events.
- **Trust for outside authors** on every outside event.
- **The client** for all of these; the inbox unchanged. 5a took "Delivery across
  a client restart" (decision-review 0018) from the backlogs.

**Epic 5b**, this workstream, in its own pull request on top of 5a's, built in
this order:

1. **Evidence on a decision:** what the turn that wrote it did, kept in the
   record (0002).
2. **The stale status:** the checker judges whether a later turn upended an
   approved decision, and the agent whose turn touched one is told (0003).
3. **Pointer entries:** the outside actions an agent took, recorded from the
   tool log (0004).
4. **Jira Cloud:** issues recognised, polled and turned into events with their
   author's trust (0005).
5. **The client:** evidence on the decision card, the stale status and its inbox
   item, pointer entries in the log and the chat, Jira on the Integrations page,
   its events and its links. No inline diff viewer.

Changed from 0001's account of 5b:

- **No ref in the engineer's repository.** The evidence entry holds the turn's
  diff, so the checker's snapshots only need to last until the next turn's diff
  is taken, as they do now. decision-review's backlog item "Snapshots that git
  prunes" closes as won't-do.
- **The transcript span is evidence too,** as the design names it.
- **Handoff entries are dropped,** as finding was: the design names them without
  a purpose or a place in the app.

From the backlogs, 5b takes:

- `followedForgeItems` decoding every decision on every round: the items a
  decision links are kept with its write (events-integrations 0010).
- A host's response cache keeping items no longer polled: an item's cached
  answers are dropped once it is not polled (events-integrations 0010).
- The checker's input dropping Codex's exit code (decision-review 0011).

Left for later:

- **Epic 6:** what a workflow does with an event, writes to outside systems,
  gates an outside reply can satisfy, a workflow run as a subscriber.
- **Epic 7:** webhooks; routing events to an Agent Manager on another machine;
  stale found by another machine's sessions.
- **Jira Data Center** (personal access tokens, `/rest/api/2`, sites under a
  path), **GitLab,** an **inline diff viewer,** and the other backlog lines.

## Options rejected

- **A ref of Kunkodo's own, `refs/kunkodo/snapshots/<session>`,** a chain of
  commits keeping every snapshot and the commits each turn made. It puts a ref
  in the engineer's repository, seen by `git log --all`, and keeps every Git LFS
  file whole for good, the cost decision-review 0011 chose unreferenced trees to
  avoid. Once the diff is in the record, nothing needs the old trees.
- **Snapshots in an object store of Kunkodo's own,** in its data directory with
  the repository's objects as alternates. Its trees would still name blobs that
  only the engineer's repository keeps, which git can prune from there.
- **Stale from lines changed again.** A refactor changes the lines under a
  decision without upending it, and a status that fires on it teaches the
  engineer to ignore it (0003).
- **Jira left to a later epic.** The operator kept it in 5b, with Data Center
  deferred.
- **Handoff entries kept, with a purpose found for them.** Nothing in the design
  or the app needs one; the operator, on dropping them: "Accepted."

## Rationale

Evidence, stale and pointer entries all rest on what the Agent Manager saw a
turn do, which 5a's event path now lets it act on. Keeping that evidence in the
record rather than in git leaves the engineer's repository as it was, and gives
the reviewer the diff on the decision itself, whatever git later prunes.
