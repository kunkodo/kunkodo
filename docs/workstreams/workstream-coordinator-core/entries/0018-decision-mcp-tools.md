---
id: 01a28e75-d8a4-7b52-bd39-b68587ffb5ff
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T13:20:17Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-agents-and-the-coordinator.md
  - 0011-decision-derived-decision-status.md
  - 0013-decision-sessions-and-agent-limits.md
  - 0028-decision-recording-policy.md
  - apps/agent-manager/src/KunkodoTools.ts
  - apps/agent-manager/src/CoordinatorConnection.ts
---

## Choice

**Seven tools,** each on behalf of the session whose token came with the call,
through the manager group of the step-4 Coordinator connection:

- reads, annotated read-only, non-destructive, idempotent and closed-world:
  `list_workstreams`; `get_workstream`, with its sessions and entries in log
  order, each decision with its status from `deriveDecisionStates`;
  `get_session_workstream`, the session's workstream id and metadata in one
  lookup, or `workstream: null` when it is in none;
- writes, annotated not read-only, non-destructive, idempotent and closed-world:
  `write_note`, `write_report`, `write_decision`, and `create_workstream` for a
  session in no workstream, which attaches it.

No tool writes a review, changes a stage, or attaches, moves or detaches a
session, except that `create_workstream` attaches the session it creates the
workstream for, which is in none until then. An entry write names the workstream
it means (0013): the agent reads its session's workstream with
`get_session_workstream` and passes its id. The Coordinator refuses any other
id. The agent can fetch the full record with `get_workstream` when it needs the
entries.

- **The turn** an entry is stamped with is Kunkodo's own, the same for both
  agents: how many of the session's prompts the Agent Manager has handed to its
  agent, so the n-th prompt of the transcript is turn n. A call during a turn
  has that turn's number; the manager never starts a turn while another runs.
  Before the first prompt a write is refused, also now that the key no longer
  needs the turn (0028).
- **The author** is `{ type: agent, name: "Claude" | "Codex" }`.
- **Idempotency.** A write takes an optional `idempotencyKey` of the agent's,
  sent as `agent:<key>`. Without one the key is
  `call:<tool>:<SHA-256 of the arguments as canonical JSON>`, so a call repeated
  in any turn, as after an answer that was lost, is written once; to write the
  same words again the agent gives a key of its own. (Until 0028 the key began
  with the turn, and the same words in a later turn were written again.) The
  Coordinator scopes keys to the session, and a repeat gets the first answer.
- **Errors** reach the model as a tool error with our own text: the Coordinator
  not set up, not running, or not answering; a write that may have been made
  ("repeat the same call, in this turn or a later one: it is not written
  twice"); another workstream; no workstream, which no longer suggests creating
  one (0028); a reference to an entry that is not an earlier decision of the
  workstream; a key used for another kind of write. What the Coordinator's
  schemas would refuse and the tools' parameters cannot say, such as a source
  trust on a decision that is not externally informed or the same decision twice
  in `supersedes`, is checked against the protocol's own schema before anything
  is sent, and refused in its words.
- **Bounded.** Each call dials the Coordinator afresh, with 3 seconds to prove
  access and 10 for the calls, and nothing is retried. Both agents are told 60
  seconds per call, far under Codex's 300.

## Options rejected

- **One `write_entry` tool with a union of kinds.** A union's JSON Schema is
  harder for the models to fill in than three flat tools, and the tools can be
  allowed one by one.
- **Loading the full log from both read tools.** An agent looking up an id for a
  write has no need to load the complete record. Keep the history in
  `get_workstream` and page it when the Coordinator can page `ListEntries`.
- **The write going to whatever workstream the session is in now,** with no id.
  An agent that read one workstream and wrote after a move would record its work
  in the wrong place (0013).
- **The agent's own turn ids** (Claude's message ids, Codex's turn ids). They
  are strings the Coordinator's integer turn cannot hold, they differ between
  the agents, and Codex's change when a thread is resumed in a new process.
- **A key derived from the arguments and the turn,** which this entry first
  chose so that the same words in a later turn, such as a recurring "tests pass"
  report, were written again. A write whose answer was lost and that the agent
  repeated in its next turn was then written twice; 0028 drops the turn, and an
  agent that means to repeat itself gives a new key.
- **Only the agent's own keys.** A model that does not pass one would write a
  repeated call twice; 0016's item 5 asks for idempotent writes regardless.
- **`needsReview` defaulting to true.** Kept required: whether a decision needs
  the engineer is the agent's call to state, and a default would hide it.
- **Retrying a call that lost its answer.** The next try could cross a write
  that committed; the agent repeats the call itself, and the key makes that
  safe.

## Rationale

The tools are the limits of 0003 and no more, and the Coordinator enforces the
same limits again (0013). Stamping the turn from the Agent Manager's own count
keeps it the same for both agents and unforgeable by either, and the derived key
turns the model's natural retry into a no-op, in whatever turn it comes (0028).
