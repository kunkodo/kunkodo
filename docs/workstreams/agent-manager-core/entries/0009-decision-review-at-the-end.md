---
id: 01a2774f-138b-7008-bc7d-fb48302f9b92
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T01:26:40Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 7
  }
authority: instructed
needs_review: true
supersedes: []
links: []
---

## Choice

For the rest of epic 1, the agent works through the whole epic without stopping
for sign-off. It records each decision as it makes it, and the operator reviews
the decisions and the implementation together at the end. Decisions made this
way stay `declared` until that review; 0007 and 0008 are the first.

How the work runs:

- **Subagents in a cycle.** Each step is implemented by one subagent and
  reviewed by another, on two models, `gpt-6.3-astra` and `claude-fable-5-2`,
  both at high effort. The models swap roles each step. If one is rate-limited,
  the other does both until both are exhausted.
- **Local until the end.** Nothing is pushed and no pull request is opened until
  the epic is complete.
- **Live runs are allowed.** The agent and its subagents may run sessions
  against the operator's installed Claude Code and Codex, on the operator's
  logins, using whatever subscription capacity they need. These runs stay out of
  `pnpm test` and CI, which use fake layers only.

The agent's own additions: at most three review rounds per step, after which the
agent settles the step and records what was left; and the agent writes every
entry itself, from what the subagents report, after checking each report against
the diff and a fresh run of the checks.

## Options rejected

- **Research, propose and get sign-off per decision,** as turns 1 to 5 of this
  session ran. The operator: "Instead of spiking/researching, proposing a bunch
  of decisions, and getting sign off before proceeding, I want you to proceed
  through the entire epic, recording your decisions as you go, and I'll review
  the decisions and the implementation together at the end."
- **Pushing the branch and opening a draft pull request early,** so CI runs on
  Linux as the work goes. The agent's recommendation. The operator: "Keep
  everything local until the very end."

## Rationale

The operator's instruction. A decision that the end review disputes is corrected
then, by a superseding decision and the code change it needs. The cost of that
rework is accepted in exchange for not blocking on each decision.

One consequence: until the branch is pushed, the checks have run on macOS only,
not on CI's Linux with Node 24 and 26.
