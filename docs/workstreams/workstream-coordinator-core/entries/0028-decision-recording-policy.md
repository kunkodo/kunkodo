---
id: 01a2919e-99ce-7e8e-ac9f-32d1629deb88
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-20T04:03:40Z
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
  - 0016-decision-workstream-at-session-start.md
  - 0018-decision-mcp-tools.md
  - 0019-decision-mcp-wiring-and-approval.md
  - ../../repo-scaffolding/entries/0003-decision-chat-authority.md
  - apps/agent-manager/src/AgentMcp.ts
  - apps/agent-manager/src/KunkodoTools.ts
  - apps/agent-manager/src/drivers/CodexDriver.ts
  - apps/agent-manager/e2e/live/ServerInstructions.test.ts
---

## Choice

Kunkodo's MCP tools say **when** to keep the record, not only how. The operator
approved the policy and its wording in outline, after a design review of the
tools found that an agent could do a day's work and record nothing.

- **The recording policy** (`kunkodoInstructions` in `AgentMcp.ts`) is the MCP
  server's instructions. An agent finds its session's workstream when
  substantive work starts, and reads its decisions before a related choice. It
  records each consequential choice as it is made, the engineer's instructed
  ones included. It reports completed research or investigations that produce
  findings worth preserving, after recording any decisions they settle, and not
  for finishing an ordinary task: the engineer said reports are "largely for
  research". A first wording that also allowed a report for "a completed step"
  made Codex report after every task in the eval (`evals/`), with its decisions
  otherwise right. Comparing options solely to recommend a choice is part of
  that decision, not research: while the agent awaits the engineer's answer, the
  recommendation stays in chat, and once the engineer agrees, the agent records
  the decision and its rationale without a separate report. In the eval's
  agreement scenario, Codex compared the options for the engineer and wrote a
  report in the first turn, then recorded the decision correctly in the second.
  The review (Astra) judged that the report should not be written: it would set
  off epic 4's checker on a choice not yet made, and it would separate the
  comparison from the decision whose rationale it is. The eval keeps scoring
  that report as a failure. It writes a note for durable context. It skips
  routine edits, progress updates and duplicates. It does all of this without
  being asked, within the session's permissions; the engineer's own instructions
  come first. A refused write is not repeated without new permission, and the
  agent tells the engineer that it is not recorded.
- **Each tool that writes repeats its trigger** in its description, so a client
  that drops the server's instructions still has it. Each entry kind has a
  purpose and a time: a note is durable context another session would need; a
  report is completed research or an investigation with findings worth
  preserving, written after the decisions it settles and never for an ordinary
  task, routine progress or a comparison made only to recommend a choice; a
  decision is a settled choice that affects how the work is built, behaves or is
  maintained. A decision stays declared until the engineer approves or disputes
  it, or a later decision supersedes it. `supersedes` says that a listed
  decision is superseded at once, before the new one is reviewed.
- **Delivery to both agents.** A live canary
  (`e2e/live/ServerInstructions.test.ts`) put a random word only in the test MCP
  server's instructions and asked each agent for "Kunkodo's word", naming no
  tool or server. Run once each, Claude Code 2.1.346 (Haiku) answered with the
  word and Codex 0.177.4 (gpt-6-luna) did not. This confirms epic 4's reading
  (decision-review 0015) that Codex does not pass a server's instructions on. So
  Claude gets the policy from the server alone, and the Codex driver gives the
  same text as a developer message (`thread/inject_items`) before the first turn
  of each thread that its process started with `thread/start`, and never on a
  resume: the thread's history keeps it. What the driver asked for decides, not
  the thread id Codex answers with, so a resume that comes back with another
  thread gets nothing either. A thread started before this change, and resumed
  after it, gets no policy: its agent keeps the record only when the tools'
  descriptions or the engineer prompt it. The canary asserts what it found, so a
  new CLI version that changes either answer fails it.
- **`authority`:** `instructed` when the engineer specified the choice or picked
  it over the agent's recommendation; `own-call` when the agent chose or
  recommended it, even if the engineer agreed in chat; `externally-informed`
  when an outside source settled it, named in `sourceTrust`. Approval is
  separate from authority (repo-scaffolding 0003).
- **`needsReview`:** true when the engineer has not already agreed to the choice
  and it is consequential, uncertain, changes agreed behaviour, or reverses an
  earlier decision; false when the engineer agreed to it in this session (said
  in the rationale), or when it is routine and within an established direction.
  It asks for attention; it neither approves nor blocks. A choice the engineer
  agreed to in chat is so `own-call` with `needsReview: false`.
- **Creating a workstream** only when the engineer asks or has already said to:
  a session in none may be so on purpose. The `create_workstream` and
  `get_session_workstream` descriptions and the "no workstream" error say so,
  where the error used to point the agent at `create_workstream`.
- **Why a session is in none.** `get_session_workstream` adds `noWorkstream`
  when `workstream` is null: `none-chosen` (started with none), `start-failed`
  (asked for at the start, and failed or never confirmed), `detached` (taken out
  later), or `unknown`. The Agent Manager reads its start outcome (0016) from
  `session_creations`. The Coordinator now keeps each session's last detach
  (migration `0002_session_detachments`, filled in from the change log), and
  `FindSessionWorkstream` on the manager group answers `detachedAt` when the
  session is in none. A detach wins over the start. A start that attached and no
  detach, a session created without a first prompt, and a Coordinator before
  0.4.0, which leaves `detachedAt` out, all read as `unknown`.
- **The idempotency key** stays optional. The derived key drops the turn:
  `call:<tool>:<SHA-256 of the arguments>`, so an identical write is written
  once in a session, in any turn, and the uncertain-write error says to repeat
  the call in this turn or a later one. To write the same words again on
  purpose, the agent gives a new key. The check that refuses a write before the
  first prompt stays: an entry is still stamped with its turn, and nothing is
  written before the engineer's first prompt.
- **Versions.** The Coordinator goes to 0.4.0 and the Agent Manager to 0.6.0
  (client 0014).

## Options rejected

- **A report of the comparison while the engineer decides,** as Codex wrote in
  the eval. It asks for review of a choice not yet made, and the decision
  recorded once the engineer agrees repeats its reasoning, or points at a report
  that is no longer the reason it was made.
- **The policy in the server's instructions alone.** The canary showed that
  Codex's model never sees them.
- **Codex's `developerInstructions` or `baseInstructions` on the thread**
  (`ThreadStartParams` and `ThreadResumeParams` in Codex 0.177.4's generated
  app-server schema). Both replace what the engineer set in Codex's settings;
  neither appends.
- **The policy as a developer message before every turn, or at every process
  start.** It would pile up in the thread's history; a resumed thread already
  has it.
- **Appending the policy to Claude's system prompt too** (`systemPrompt.append`,
  as epic 4 does for its trust rule). Claude already sees the server's
  instructions, and when the server did not connect the policy names tools that
  it does not have. The append stays available if a later Claude Code stops
  passing instructions on.
- **A key from the arguments and the turn,** as 0018 had it. A write whose
  answer was lost and that the agent repeats in its next turn was written twice.
  A recurring report with the same words is rarer, and a new key covers it.
- **Only the agent's own key, required.** A model that leaves it out would write
  a repeat twice; the derived key keeps that safe.
- **`noWorkstream` from the Agent Manager alone.** The engineer detaches through
  the Coordinator's client group, which the Agent Manager never sees, so an old
  start request would outlive the engineer's detach.
- **Finding a detach by searching the change log on every read.** `change_json`
  is TEXT on both dialects, so the search would read the whole log.
- **Encouraging the agent to create a workstream for a session in none,** as the
  old error did. An engineer who started a session in none, or detached it, gets
  it back in a workstream they did not ask for.

## Rationale

The design's promise is that agents report what they did and decided, for
engineers to review. The tools gave the structure to keep that record but
nothing that said keeping it was part of the job, so whether a workstream got a
record depended on the model's initiative. The kinds, authority and review flag
now say what each means and when, in words that match the record format's own
rules. Parity is in what each model gets, not in the transport: the canary
showed the transports differ, so the same text reaches Codex by the one additive
mechanism it has.
