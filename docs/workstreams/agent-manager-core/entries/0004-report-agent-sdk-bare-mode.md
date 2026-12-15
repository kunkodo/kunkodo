---
id: 01a2771a-e245-79b1-987e-4fe2b1391cd6
kind: report
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T00:29:40Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 2
  }
links:
  - ../../repo-scaffolding/entries/0012-decision-agent-sdk-on-cli-login.md
  - https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk
---

The check 0012 left for epic 1: does the Agent SDK start Claude Code in bare
mode, which would lose the subscription login?

**It does not. 0012 stands.** One assumption in it is wrong, though: by default
the SDK does not run the engineer's installed CLI.

## What was checked

`@anthropic-ai/claude-agent-sdk` 0.3.347, the latest on npm on 2026-12-15, on
macOS arm64, with Claude Code 2.1.346 installed and signed in with a
subscription.

- **The command line.** `sdk.mjs` builds the CLI arguments starting from
  `--output-format stream-json --verbose --input-format stream-json`. It never
  adds `--bare` or `-p`, and it never sets `CLAUDE_CODE_SIMPLE`. Those strings
  appear in `sdk.mjs` only in the list of known environment variable names.
- **A real run.** A script ran `query()` once with the prompt "Reply with the
  single word ok.", in a cleared environment (`env -i` with `HOME`, `USER`,
  `PATH` and `TERM` only, so no `ANTHROPIC_API_KEY`). It ran twice: once with
  the SDK's default binary, and once with `pathToClaudeCodeExecutable` set to
  the installed `claude`. Both runs:
  - reported `apiKeySource: "none"` in the init message and returned "ok", so
    they authenticated with the stored login, not an API key;
  - ran a `SessionEnd` hook from the operator's user settings. Bare mode skips
    settings-file hooks (the SDK's own `bareMode` type says so), so neither run
    was in bare mode.

## The bundled binary

The SDK lists a platform package for every OS and architecture as optional
dependencies (`@anthropic-ai/claude-agent-sdk-darwin-arm64` and so on), and its
`pathToClaudeCodeExecutable` option is documented as "Uses the built-in
executable if not specified". The default run reported Claude Code 2.1.347, the
version bundled with the SDK. The run on the installed CLI reported 2.1.346.

Both read the same login and the same user settings. So the subscription point
of 0012 holds, but "runs the engineer's installed CLI" is true only if the Agent
Manager passes `pathToClaudeCodeExecutable`. The SDK also needs a minimum CLI
version for some features: delivering MCP servers at launch requires 2.1.326 or
newer, and an older CLI started through `pathToClaudeCodeExecutable` fails at
startup. Which binary the Claude driver uses is a decision still to make.

## Not checked

- Linux and Windows. The flags are the same on every platform, but no run was
  made there.
- Behaviour after the paused billing change named in 0012, should it resume.
