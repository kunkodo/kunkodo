---
id: 01a299ac-9def-7cdf-a445-49d6193abf3f
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T17:35:56Z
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
  - docs/workstreams/evidence-pointers-jira/entries/0002-decision-evidence.md
  - docs/workstreams/evidence-pointers-jira/entries/0004-decision-pointer-entries.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - docs/workstreams/workstream-coordinator-core/entries/0012-decision-coordinator-store.md
  - packages/protocol/src/Workstream.ts
---

## Choice

How evidence (0002) and pointer entries (0004) are written and kept, where those
entries leave it open:

- **Two calls of the manager group,** `WriteSessionEvidence` and
  `WriteSessionPointer`, beside `WriteSessionCheck`, each with a closed input
  (`EvidenceEntryInput`, `PointerEntryInput`) and read open, as other entries
  are: a file's change, a test's result and a pointer's action from a later
  version are kept as their text.
- **Authored as the session's agent,**
  `{ type: agent, name: "Claude" | "Codex" }` with the session's stamp, as a
  check is authored as its checker's agent. An agent cannot write either kind:
  they are only in these calls, never in `AgentEntryInput`. A checker writes
  neither (`CheckerWriteForbidden`).
- **The turn in the body,** `turn: { id, turn }`, as a check's `checkedTurn`, so
  a reader needs nothing else to open it. The Coordinator refuses a turn of
  another session or one after the stamp's turn (`NotSessionTurn`).
- **One evidence entry per turn, and each decision in one at most, ever.** The
  Coordinator keeps, with each evidence write, the turn it covers and the
  decisions it lists (`evidence_turns`, `evidenced_decisions`, migration
  `0005_entry_indexes`), and checks them in the write's transaction:
  - A second evidence entry for a session's turn is refused
    (`TurnEvidenceExists`), whatever it says. A retry with the first's
    idempotency key answers as the first did, whatever its body, as every
    Coordinator write does (workstream-coordinator-core 0012).
  - `decisions` are exactly the decisions the session wrote in that workstream
    stamped with that turn, as committed when the evidence is written: one of
    another turn, session or workstream is refused (`InvalidDecisionReference`,
    `outside_turn`), and one of the turn left out is refused too (`unlisted`).
    So evidence never presents an earlier decision as the turn's own.
  - `lateDecisions` are decisions the session wrote in that workstream in an
    earlier turn, after that turn's boundary was captured (decision-review
    0028): each of a turn before the evidence's (`outside_turn`).
  - No decision in either list is listed by an evidence entry already
    (`already_evidenced`).
  - Either list may be empty, not both, and a decision is in one list only.
- **A decision's evidence** is the one entry that lists it, in either list. The
  turns' evidence is written in turn order: a turn's own decision that a later
  turn's evidence took as late is the later turn's.
- **At most 100 decisions in each list,** the protocol's list maximum. A turn
  with more gets no evidence: the Coordinator refuses it as incomplete, and the
  Agent Manager logs it (backlog).
- **The project is the Agent Manager's `ProjectId`.** Stale compares files only
  within one project, on the machine that ran both sessions (stale from another
  machine is epic 7's).
- **Evidence's shape:** `commits` (`sha`, full 40 or 64 hex, and `subject`);
  `files` (`path`, `previousPath` for a rename or copy, `status` added,
  modified, deleted, renamed, copied or type_changed, lines `added` and
  `removed`, `binary`, and `hunks` by git's line numbers); `diff`, the patch;
  `tests` (`command`, `result` passed, failed or unknown, `toolCallId`); `span`,
  the session log's `fromCursor` and `toCursor`.
- **One `cut` flag** for whatever was left out to fit: the patch past 200,000
  characters (the checker's bound), files past 500 or with a path past 300
  characters, hunks past 100 a file or 2,000 in all, commits past 100, test runs
  past 100. With these bounds the largest evidence, 100 decisions in each list
  and every character the worst JSON allows, is about 3.9 MB, under a change's 4
  MiB (`ChangeLog.test.ts`).
- **A pointer's link** is a typed link (workstream-coordinator-core 0026) whose
  target must be a forge item the Coordinator recognises, of a kind its action
  is taken on: an opened pull request or a merge on a pull request, an opened
  issue on an issue, a push on a commit, a comment on any of the three. The item
  is read from the target, so a writer may leave `forge` out: the Coordinator
  puts every pointer through its input's schema before anything is written,
  whoever calls, and keeps and polls the item read there, and follows it as
  below.
- **The session follows the item of a pointer to what it opened or commented
  on,** as 0004 has it (`pull_request_opened`, `issue_opened`, `commented`), in
  the write's transaction, as the session that writes a decision follows it
  (events-integrations 0007), unless it closed. The answer's cursor is the new
  subscription's, or the entry's when the session followed the item already. A
  push or a merge is recorded, and its item kept and polled as any linked item
  is, but the session does not follow it: the answer's cursor is the entry's.
- **What is polled is kept with the write.** Migration `0005_entry_indexes` adds
  `linked_items` (an entry and the address of each forge item it links) and
  `superseded_decisions`, filled in the transaction of each decision or pointer,
  and for the decisions before it by the migration. The poller reads the items
  of every entry but a superseded decision, and decodes nothing. A pointer's
  item is polled for good, as a decision's is until it is superseded.

## Options rejected

- **One call for every entry the Agent Manager writes,** with a union input.
  Each kind has its own checks and its own errors (a pointer names no decision,
  evidence follows nothing), which one call would merge into one list the caller
  cannot rely on.
- **An author of its own,** such as `{ type: "kunkodo" }`, for what the Agent
  Manager records. Every reader that shows an author would need it, and
  `deriveDecisionStates` would treat it as an agent anyway; the kind already
  says the Agent Manager wrote it, and 0004 has it written in the session's
  name.
- **The project's path, or its git remote,** for `project`. A path is the
  engineer's file layout sent to a service a team may share, and differs from
  machine to machine; a remote may be missing, one of several, or renamed.
- **One `late` flag** for the whole entry. A boundary covers its own turn's
  decisions and late ones together, so a flag would mark the own ones late or
  the late ones current; a reader could not tell which a decision is.
- **A late marker on each decision.** Two lists say the same with plain ids, and
  keep the list of the turn's own decisions what a reader expects.
- **Several evidence entries for one boundary,** each with part of its
  decisions, for a turn with more than one entry holds (round 1 of this step's
  review). Parts of one boundary could disagree: two parts of a turn could carry
  opposite test results for the same span and tool call, and a decision covered
  by one could be listed again as late in the next turn's, so a decision would
  have several evidence entries and no way to tell which is its own. 0002 has a
  turn's decisions share its evidence: one entry, checked by the Coordinator,
  keeps that true.
- **A turn's own decisions taken as given,** whatever else the session wrote in
  that turn. A decision left out would have no evidence, with nothing to say so.
- **A count of what was cut** for each list. The reader needs to know the
  evidence is partial, not by how much; the patch and the files say the rest.
- **Longer paths with fewer files,** or the patch cut harder. A turn that
  touches many files is the one whose overlap matters for stale, and the
  checker's own bound for the patch keeps the evidence what the checker saw.
- **Deriving the polled items from the log each round,** as before. It decoded
  every decision every round (the backlog item 0001 took). A flag updated on the
  decision's row is refused: entries are never changed
  (workstream-coordinator-core 0012).
- **Following every pointer's item,** pushed commits and merged pull requests
  included, as this step first did (the whole branch's review). 0004 has the
  session follow what it opened or commented on, so that replies reach it; a
  merged pull request's conversation is over, and a pushed commit's events are
  its checks, which 0004 did not ask for (backlog).
- **Polling a pointer's item only while the session follows it.** The record
  keeps the item's state for whoever reads the log later, as for a decision.

## Rationale

The calls follow `WriteSessionCheck`, so the Agent Manager writes everything it
records the same way, and the Coordinator checks each in the write's
transaction. The bounds keep the largest entry inside one change of the log,
which the whole feed depends on, while keeping what the checker and the engineer
need. Keeping the linked items with the write removes the last place the poller
decoded entries, and lets a pointer's item join the same query.
