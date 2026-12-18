---
id: 01a27fd9-fe80-7863-bb04-cd086f6d204a
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T17:15:22Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 4
  }
authority: instructed
needs_review: true
supersedes: []
links:
  - docs/workstreams/agent-manager-core/entries/0009-decision-review-at-the-end.md
---

## Choice

Epic 2 runs as epic 1 did (agent-manager-core 0009), which covered epic 1 only:

- The agent works through the whole epic without stopping for sign-off, records
  each decision as it makes it, and the operator reviews the decisions and the
  implementation together at the end.
- Each step is implemented by one subagent and reviewed by another, on
  `gpt-6.3-astra` and `claude-fable-5-2`, swapping roles each step. If one is
  rate-limited, the other continues. At most three review rounds per step.
- Live runs on the operator's Claude Code and Codex logins are allowed, kept out
  of `pnpm test` and CI, and never touch the operator's settings or other
  sessions.
- No checkpoint during the epic. The operator reviews the UI through Storybook
  and Chromatic.
- Local until the end, with one exception: Storybook (0003) goes first, in a
  pull request of its own, pushed and opened before the epic's other work. The
  epic's branch builds on it.

## Options rejected

- **A checkpoint to see the UI before the end.** The agent's recommendation. The
  operator: "No, run this all the way to the end", reviewing the UI with
  Storybook and Chromatic instead.
- **Storybook as a step inside the epic's branch.** The operator was open to
  splitting it into its own pull request first, so that the UI can be reviewed
  in Chromatic from the start.

## Rationale

The operator's instruction, confirmed again for this epic. Pushing the Storybook
pull request early also runs CI on Linux before the end, which epic 1 lacked.
