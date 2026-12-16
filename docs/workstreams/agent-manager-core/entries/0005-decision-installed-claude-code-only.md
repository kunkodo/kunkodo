---
id: 01a27723-e2ef-78eb-b009-81f2f3afca94
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T00:39:30Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - ../../repo-scaffolding/entries/0012-decision-agent-sdk-on-cli-login.md
  - 0004-report-agent-sdk-bare-mode.md
---

## Choice

The Claude driver runs the engineer's installed Claude Code, always passing
`pathToClaudeCodeExecutable`. Kunkodo does not ship the Claude Code binary the
Agent SDK bundles: `pnpm-workspace.yaml` removes the SDK's platform packages
with the override `"@anthropic-ai/claude-agent-sdk-*:optional": "-"`.

Before starting a session, the Agent Manager checks the installed version
against a minimum and reports a clear error if Claude Code is missing or too
old. The minimum is the one the pinned SDK documents (2.1.326 for 0.3.347), and
it is raised whenever the SDK is updated.

This makes true what 0012 assumed: that the SDK runs the engineer's installed
CLI.

## Options rejected

- **The bundled binary by default, with a setting for the installed CLI.** The
  agent's first recommendation. It pins the binary's version alongside the SDK,
  but ships 321 MB per platform (darwin-arm64, measured) and keeps two ways of
  running Claude Code to test.
- **The bundled binary only.** Updates the engineer installs would not reach
  Kunkodo sessions until the SDK is bumped, against the design's "running off
  the installed Claude, Codex, etc. installations".
- **`ignoredOptionalDependencies`.** It removes the packages too, but pnpm 12.29
  warns that it is deprecated and that pnpm 13 will not read it, naming
  `overrides` with `:optional` as the replacement.

## Rationale

The design's premise is that agents run on the CLIs the engineer has installed,
under their own login. With the binary left out, a missing
`pathToClaudeCodeExecutable` fails at once with "Native CLI binary for
darwin-arm64 not found", so nothing falls back silently. A run on the installed
CLI (2.1.346) with the binary packages left out started, used the stored login
(`apiKeySource: "none"`) and answered.

What this gives up is pinning: the SDK and the installed CLI can drift apart
within the minimum version. The version check bounds that drift.
