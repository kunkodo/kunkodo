---
id: 01a27c6d-4367-7321-9301-a2b08e140c00
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-16T01:17:45Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 78
  }
authority: instructed
needs_review: true
supersedes: []
links:
  - 0017-decision-claude-driver-and-processes.md
  - 0018-decision-codex-behaviour.md
---

## Choice

Asked for by the operator while reviewing 0017 and 0018. Both were changed to
match before they were merged.

- **Automatic and full-access modes are offered, for both agents.** The
  operator: "Those are legitimate modes and frankly the most common ones."
  `auto` lets the agent's own reviewer decide what needs approval: Claude Code's
  classifier, or Codex's automatic reviewer. Full access asks for nothing, and
  Codex then runs without a sandbox.
- **A session is in one of these only because its owner chose it.** An agent
  that switches itself there is set back or ended.
- **The default still asks,** until there is an interface in which an engineer
  can choose a default of their own.
- **A plan of Claude's can be approved.** It is a permission request. Each way
  to approve it names the mode that follows, so it is clear that the mode
  changes.
- **Subagents are off for both agents,** and so are goals. Claude's would have
  been on, but only within a turn. The operator: "let's back it out and get it
  right the first time."
- **The model `opusplan` is refused for now.** Claude Code names Sonnet as the
  session's model also while Opus plans. The session would save that over the
  choice, and plan with Sonnet from its next process on. The operator chose to
  leave it for later. When the engineer's own Claude settings name it, there is
  a notice.

## Options rejected

- **Leaving these modes out because approvals belong to the session's owner.**
  This was 0017's first version. The owner who chooses the mode has given their
  approval by that.
- **Approving a plan only by changing the mode.** It also works, but nothing
  tells the user so.
- **Subagents for Claude only, within a turn.** The two agents would behave
  differently, and a first version that ends with the turn would have to be
  replaced.

## Rationale

The modes are how engineers use these agents already. Kunkodo's part is that the
session always shows the mode it is in, and that nobody but its owner loosens
it.
