---
id: 01a2773e-d7d2-77b2-8d7c-c46736c8d3d2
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
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "The internal session interface follows ACP v2's lifecycle"
  - https://github.com/agentclientprotocol/agent-client-protocol/blob/schema-v2.0.0-beta.7/docs/protocol/v2/migration.mdx
  - https://github.com/agentclientprotocol/agent-client-protocol/blob/schema-v2.0.0-beta.7/schema/v2/schema.json
  - 0001-decision-epic-1-scope.md
  - 0008-decision-codex-app-server.md
---

## Choice

Each agent CLI gets a driver behind one internal session interface. The
interface takes its model and names from ACP v2's stable baseline, as of
`schema-v2.0.0-beta.7`. It is an internal Effect interface, not ACP on the wire:
drivers do not speak ACP, and nothing outside the Agent Manager sees it.

**Identity.** A session has a Kunkodo id (UUIDv7), assigned by the Agent
Manager. The driver's own id (the Agent SDK's `session_id`, Codex's `threadId`)
is stored beside it and never leaves the driver and the store.

**Operations,** each with its ACP v2 counterpart:

| Operation    | ACP v2                       | What it does                                                                                                                                                                                                                             |
| ------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new`        | `session/new`                | Start a session in `cwd` (the worktree, 0001), with initial config.                                                                                                                                                                      |
| `resume`     | `session/resume`             | Reattach a stored session after idle shutdown or a restart. History replay, when a client wants it, comes from the Agent Manager's store, not the driver.                                                                                |
| `prompt`     | `session/prompt`             | Insert a user message and return its `messageId` at once. Turn progress and its end arrive as updates. A prompt sent while a turn runs is held by the Agent Manager and starts the next turn, in the order received; it is not rejected. |
| `cancel`     | `session/cancel`             | Stop the running turn. Pending permission requests are answered `cancelled`, then the session goes idle with `stopReason: cancelled`.                                                                                                    |
| `close`      | `session/close`              | Cancel as above, then stop the agent process.                                                                                                                                                                                            |
| `setConfig`  | `session/set_config_option`  | Change a config option. Epic 1 has two: `model` and `mode` (the permission mode).                                                                                                                                                        |
| `updates`    | `session/update`             | The session's stream of updates (below).                                                                                                                                                                                                 |
| `permission` | `session/request_permission` | Answer a pending permission request with an option id, or `cancelled`.                                                                                                                                                                   |

**Updates** are upserts keyed by id, as in v2: an omitted field is unchanged and
a value replaces it. Epic 1 uses `state_update` (`running`, `idle`,
`requires_action`; idle carries `stopReason`: `end_turn`, `max_tokens`,
`max_turn_requests`, `refusal`, `cancelled` or `error`), `user_message`,
`agent_message_chunk`, `agent_thought_chunk`, `tool_call_update` (the first
update for an unseen `toolCallId` creates the call), `tool_call_content_chunk`,
`plan_update`, `usage_update` and `notice`. Consumers ignore variants they do
not know.

**Permission requests** carry a `title`, an optional `description` and a subject
(the tool call), and offer options of the four v2 kinds: `allow_once`,
`allow_always`, `reject_once` and `reject_always`. `allow_always` lasts for the
session only and is never written to the agent's settings files. Rejecting
declines the one call; the turn carries on, except for a plan, after which the
agent ends its turn. Only the session's owner answers (design doc, "Inbox and
requests"), unless they have chosen a mode that does not ask them (0019).

**Prompt content** is `text` and `resource_link` in epic 1, the v2 baseline.

**Left out of epic 1:** auth methods (the engineer signs in through the CLI; the
Agent Manager only reports whether a login is present), listing and deleting
sessions through the driver (the store lists them), titles from the agent, fork,
rewind, elicitation, terminals, `tool_call/cancel` and background work.

## Options rejected

- **ACP v1's lifecycle.** v1 is stable and v2 is in Preview. But in v1 the
  `session/prompt` response ends the turn and a busy session rejects prompts.
  Both the Agent SDK and Codex's app-server work the v2 way: the SDK reports
  `session_state_changed` with exactly v2's three states and accepts prompts
  during a turn; Codex's `turn/start` returns at once and `turn/completed`
  arrives later.
- **Speaking ACP on the wire to the drivers,** through ACP adapters for both
  CLIs. It would add a process and a translation layer per driver, and tie the
  Agent Manager to adapter releases, for an interface nothing outside the Agent
  Manager uses.
- **Making `allow_always` persistent.** Codex's matching decision,
  `acceptForSession`, is session-scoped; its persistent variant writes an
  exec-policy rule. Session scope is the one both drivers can honour, and it
  keeps Kunkodo from editing an engineer's agent settings.
- **Letting a prompt sent mid-turn steer the running turn.** Both CLIs can: the
  Agent SDK may fold a queued user message into the running turn, and Codex has
  `turn/steer`. But they differ in when and how the message lands, and ACP core
  has no steering. Holding the prompt in the Agent Manager until the session is
  idle behaves the same on both. Steering can be added later as a config option.

## Rationale

The design doc fixes the lifecycle as ACP v2's, and the research shows it is
also the shape both drivers already have, so the drivers stay thin.

v2 being in Preview is a smaller risk than it looks: the interface is internal,
so a later v2 change costs a rename inside the Agent Manager, not a
compatibility break. Pinning to `schema-v2.0.0-beta.7` gives the names a fixed
reference until then.

Replaying history from the Agent Manager's own store, rather than from each
driver, gives one replay path for both: Codex's `thread/resume` does not replay,
and the store holds the transcript anyway (0001).
