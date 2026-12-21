---
id: 01a29999-ba48-73a4-a31e-00b154acfdc9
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
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Decisions and review": anatomy
  - docs/workstreams/decision-review/entries/0011-decision-checker-input.md
  - docs/workstreams/decision-review/entries/0028-decision-capture-the-turn-before-dispatch.md
  - docs/workstreams/workstream-coordinator-core/entries/0011-decision-derived-decision-status.md
---

## Choice

The Agent Manager records what a turn that wrote decisions did, as an entry of
its own, for Claude and Codex alike:

- **A snapshot at the end of every turn** of a session in a workstream, whether
  the checker is on or not, taken as the checker's are (decision-review 0011)
  and at the same boundary (0028). Each snapshot also records HEAD's commit.
- **An `evidence` entry** for each turn that wrote decisions, in the session's
  workstream, written by the Agent Manager through a call of its own, as checks
  are. It names the decisions it covers and holds:
  - **the commits** the turn made: those between HEAD at the previous boundary
    and HEAD at this one;
  - **the diff** between the two snapshots, with each changed file, its hunks
    and its added and removed lines, capped as the checker's diff is and marked
    when cut;
  - **the test runs** recognised in the turn's tool calls: the command, passed,
    failed or unknown, and the tool call it came from. A test run is a shell
    command that runs a known test runner (`pnpm`/`npm`/`yarn`/`bun test`,
    vitest, jest, pytest, `go test`, `cargo test` and the like). Codex gives the
    exit code; Claude gives whether the call failed;
  - **the transcript span:** the session, the turn and its log cursors, which
    open only on the machine that ran the session.
- **Evidence covers the whole turn,** not one decision: a turn's decisions share
  it.
- A decision written after its turn was captured gets the next boundary's
  evidence, which says so (0028's late decisions).

## Options rejected

- **Evidence stamped on the decision.** A decision is written during its turn,
  and the evidence exists only once the turn ends; entries never change.
- **Evidence in a table beside the log,** as forge metadata is. Stale is derived
  from the log (0003), and workstream-coordinator-core 0011 keeps derived status
  to the entries alone.
- **The hunks of each decision,** mapped by the agent or by a heuristic. The
  agent's mapping is its own account, not what the Agent Manager saw; no
  heuristic maps a choice to lines reliably.
- **Only the snapshots, with the diff read from git when shown.** Git prunes
  trees that nothing refers to, and a ref in the engineer's repository was
  rejected (0001).
- **Snapshots only when the checker is on,** as now. Evidence would then depend
  on a setting that is off by default.
- **Claude's own report of a commit** (`gitOperation` on its Bash result) for
  the commits. Codex has none; HEAD at each boundary gives both agents' commits,
  and the engineer's, the same way.

## Rationale

The design's anatomy of a decision has the Agent Manager attach the commits,
diff hunks, test runs and transcript span. Recording them once, at the boundary
the checker already uses, gives the reviewer what the turn did without trusting
the agent's account, and gives the checker what it needs to judge stale.
