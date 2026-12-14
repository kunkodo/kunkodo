---
id: 01a27199-8251-7d2d-b6a6-b85a8c97b141
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-13T22:50:15Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 3
  }
authority: externally-informed
source_trust: vendor documentation (Anthropic help center and Claude Code docs)
needs_review: true
supersedes: []
links:
  - https://support.claude.com/en/articles/15036540-use-the-agent-sdk-with-your-claude-plan
  - https://code.claude.com/docs/en/headless
  - https://thenewstack.io/anthropic-pauses-claude-agent-sdk-subscription-change-
---

## Choice

The Agent Manager drives Claude Code through the Claude Agent SDK, which runs
the engineer's installed CLI under the login they made themselves. Kunkodo never
handles Claude credentials. No epic 0 spike is needed.

## Options rejected

- **Driving `claude -p` directly.** Anthropic's headless docs say `--bare` is
  recommended for scripted calls and will become the default for `-p`. Bare mode
  skips OAuth and the keychain, so the subscription login would stop working.
- **API key authentication only.** Engineers would have to pay per token on top
  of the subscriptions they already have. That cuts against the design's premise
  of "running off the installed Claude, Codex, etc. installations".
- **A spike to prove subscription use works.** The research answered this
  question: Anthropic's help article says the Agent SDK, `claude -p` and
  third-party app usage all draw from the subscription's usage limits. Several
  existing apps work this way.

## Rationale

The SDK is Anthropic's supported way to run Claude Code programmatically. A
billing change announced for 15 June 2026 would have moved SDK usage onto a
separate monthly credit. It was paused on 16 June, and the help center says "for
now, nothing has changed". If it comes back, the driver stays the same and only
the cost to engineers changes.

Still unverified (left for epic 1): whether the SDK starts the CLI in bare mode.
If it does, this decision is superseded.
