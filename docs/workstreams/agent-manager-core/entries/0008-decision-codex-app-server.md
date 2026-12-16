---
id: 01a2773e-d7d2-7e6c-a127-173f07ae2ba9
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T01:08:56Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 5
  }
authority: externally-informed
source_trust:
  vendor source and documentation (openai/codex at rust-v0.177.4, OpenAI's Codex
  docs)
needs_review: true
supersedes: []
links:
  - https://github.com/openai/codex/tree/rust-v0.177.4/codex-rs/app-server-protocol
  - https://learn.chatgpt.com/docs/app-server
  - https://learn.chatgpt.com/docs/codex-sdk
  - 0005-decision-installed-claude-code-only.md
  - 0007-decision-session-interface.md
---

## Choice

The Codex driver runs `codex app-server` from the engineer's installed `codex`
binary, speaking its JSON-RPC protocol over stdio, one app-server process per
session. As with Claude Code (0005), Kunkodo ships no Codex binary, and the
Agent Manager checks the installed version before starting a session. The
minimum is the version the driver was tested against, 0.177.4 today, because
Codex documents no compatibility guarantee.

Every thread is started with `approvalsReviewer: "user"`, so approval requests
come to the Agent Manager and its owner, unless the owner has chosen the `auto`
mode (0019). Otherwise "eligible OpenAI sessions" default to `auto_review`,
where a subagent decides.

The mapping onto the session interface (0007):

- `new` is `thread/start` (with `approvalPolicy`, `sandbox` and `model`, but not
  `cwd`: see 0018); `resume` is `thread/resume` with the stored `threadId`.
- `prompt` is `turn/start`. A prompt arriving during a turn is held until
  `turn/completed`.
- `cancel` is `turn/interrupt` with the running turn's id. The interrupted
  `turn/completed` becomes idle with `stopReason: cancelled`.
- `item/agentMessage/delta` and the reasoning deltas become message and thought
  chunks. `commandExecution`, `fileChange` and `mcpToolCall` items become
  `tool_call_update`s, and `turn/plan/updated` a `plan_update`.
- `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`
  become permission requests: `allow_once` is `accept`, `allow_always` is
  `acceptForSession`, and both reject kinds are `decline`.
  `acceptWithExecpolicyAmendment`, which writes a persistent rule, and `cancel`,
  which also interrupts the turn, are not offered.

## Options rejected

- **`@openai/codex-sdk`.** It runs one `codex exec` process per turn and has no
  approval callbacks: approval policy is fixed at startup, so permission prompts
  could not reach the owner. It also uses a bundled binary unless
  `codexPathOverride` is set.
- **`codex exec --json`.** The same limits, without the SDK's wrapper.
- **`codex mcp-server`.** Removed from Codex.
- **`@agentclientprotocol/codex-acp`.** It wraps the same app-server in ACP.
  0007 rejects ACP on the wire, and this adapter depends on `@openai/codex`,
  which would bring a bundled binary back. It stays useful as a reference for
  the mapping.
- **One app-server for the whole Agent Manager.** It can host many threads, but
  one crash would take every Codex session with it, and idle shutdown per
  session (0001) is simpler when each session owns its process, as each Claude
  session does.

## Rationale

OpenAI's docs point clients that "handle authentication, conversation history,
approvals, and streamed agent events" at app-server. It is the only option with
server-to-client approval requests, interrupt, and resume after a restart, and
it runs the installed binary as is.

Two risks, for the operator to weigh:

- **app-server is marked "[experimental]"** in the CLI, and methods are removed
  between releases (`thread/rollback` was). Pinning a tested minimum version,
  checking each message the driver uses against a schema written for that
  version, and ignoring unknown notifications and item types bounds this.
- **Login.** app-server uses the engineer's existing ChatGPT login from
  `CODEX_HOME`. OpenAI's app-server page says "App-server authentication has
  never been permitted for commercial or hosted services", and that a "local or
  open-source application using Codex app-server authentication" can continue
  using it, "though we recommend migrating to Sign in with ChatGPT". Kunkodo is
  open source and runs on the engineer's own machine, so it is allowed today.
  Two things would reopen this: offering Kunkodo as a hosted service, or OpenAI
  narrowing the allowance. Sign in with ChatGPT is the path OpenAI names for
  either case.
