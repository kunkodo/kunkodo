---
id: 01a29f54-8ef3-786b-ba33-3585ac806472
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T19:57:28Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0004-decision-triggers-and-subscriptions.md
  - docs/workstreams/workflows/entries/0011-decision-agent-manager-runs.md
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/decision-review/entries/0014-decision-event-element.md
  - apps/agent-manager/src/AgentEvents.ts
  - packages/protocol/src/AgentEvent.ts
  - packages/client/src/Transcript.ts
---

## Choice

An agent step is told what started its run, the same way for Claude and Codex:

- **The first prompt of each session a run makes** begins with the trigger, in
  one `<kunkodo-event>` element, and the step's own prompt follows it as a
  second block. A step that continues the run's session sends its prompt alone:
  that session was told when it was made.
- **For an event,** the element is the one any session gets for it
  (decision-review 0014): its kind, the item or the decision, the author with
  their trust, and their words, escaped and never cut. So a run's inputs are the
  whole event, and only what clients are shown of a run is cut (0011).
- **For a turn that wrote decisions,** `kind="decisions_written"` with the
  session and the turn, and the decisions' ids, at most 100, as its body.
- **For a start by hand,** `kind="manual"`, saying that the engineer started it.
- **The prompt's origin carries the trigger** beside the step. What reads an
  event from a prompt's origin reads it there too: a decision or a workflow
  written in that turn is flagged `unvouched_event` when the event's author is
  unvouched, and Codex is given the current trust rule with the prompt.
- **The transcript** shows the event as its card, or one line for the other
  triggers, and then the step's prompt as the workflow's, not as the engineer's
  message.

This follows 0004, "a run's inputs are the trigger's typed data": the inputs
were kept with the run, where a write step finds the trigger's item, and are now
given to its agent steps too, still as data and with no templates in the prompt.
It follows events-integrations 0005 as it stands: the trust is on the element,
the rule in each agent's guidance applies to it, and the flag is set by the
Agent Manager without the agent's help.

## Options rejected

- **Leaving the prompt alone,** as 0011 did. A workflow that answers a comment
  could not say which one: its agent could only look around the workstream.
- **Placeholders in the prompt** for the event's fields. That is the template
  language 0002 rules out, and it would put an outside author's words among the
  engineer's.
- **The event as a prompt of its own,** before the step's. It would be a turn of
  its own, which the agent would answer before it knew what the step wants, and
  the step's own turn would then hold no event and flag nothing.
- **The event cut to a bound of the run's own.** The end of a comment can take
  back its start, which is why decision-review 0014 cuts nothing.
- **The trigger with every step's prompt.** A continued session has it already,
  and would read one event as several.
- **Manager context instead of the prompt,** as the stale notice is given. The
  transcript would not show what the agent was told, and an outside author's
  words would stand where Kunkodo's own do.

## Rationale

Events already have a form the agents are taught to read as data, a card, and a
rule that flags what rests on an untrusted author. Giving a run's trigger in
that form makes all three apply to workflows, with nothing new for an agent to
learn.

**Known limit.** The flag is on the turn that held the event, as
events-integrations 0005 has it. A decision that a later step writes in the same
session is not flagged, though the comment is still in its history.
