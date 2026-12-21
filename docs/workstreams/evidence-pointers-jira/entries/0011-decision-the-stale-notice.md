---
id: 01a29a69-1b40-7550-a902-a9b4b9e7eca5
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T21:01:49Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/evidence-pointers-jira/entries/0003-decision-stale.md
  - docs/workstreams/evidence-pointers-jira/entries/0010-decision-stale-in-the-agent-manager.md
  - docs/workstreams/decision-review/entries/0029-decision-guidance-at-session-start.md
  - apps/agent-manager/src/StaleOverlap.ts
  - apps/agent-manager/src/SessionActors.ts
---

## Choice

How the working agent is told that its turn touched approved decisions (0003),
with or without the checker:

- **In the manager's context of the next prompt,** the text the Agent Manager
  already hands each agent apart from the user's words: Claude gets it through
  the `UserPromptSubmit` hook's `additionalContext`, Codex as a developer
  message before the turn, both prefixed "This notice is from the Kunkodo Agent
  Manager, not from the user". The same text, by the same path, for both.
- **The next prompt** is the first one dispatched after the turn's boundary,
  whoever sent it, the engineer or an event, queued before the turn ended or
  not. The touches are kept at the boundary itself (0010), so they are there for
  it. Nothing is queued and nothing resumes the session for them.
- **What is named** is read from the Coordinator as that prompt is handed to the
  agent, outside the session lock: for each workstream the touches belong to
  (the touched boundary's, wherever the session is now), its log, for the
  touched decisions still approved there (0010), each lookup with its own
  deadline of 3 seconds, all at once: what answered is told, whatever the others
  do. A touch whose evidence is not written yet, or whose workstream does not
  answer in time or fails, for any reason, a missing Coordinator token included,
  **waits** for the prompt after, and so on: without the log no decision can be
  named, and a notice that named none, or named some no longer in force, would
  ask the agent to supersede what it cannot see or should not. A touch of
  decisions no longer approved, or of a workstream that is gone, has nothing to
  tell: it is marked told.
- **A cancel during that wait** settles the turn without handing the prompt to
  the agent, and keeps the touches for the next prompt.
- **Given once.** The touches are marked told once the agent has confirmed that
  it got the prompt, as the restart notice is. A prompt the agent refused, or
  did not confirm in time, leaves them for the next one. They survive restarts
  until then.
- **Decisions of another workstream** than the session's current one, read with
  the same deadline, are marked `outside="true"`. The Coordinator lets a session
  write only in its own workstream and supersede only decisions there, so for
  those the agent is told it cannot supersede them from this session and to say
  so in its reply or in a report, naming the decision, so that the engineer or a
  session in its workstream can supersede it. Without an answer on the session's
  workstream nothing is marked, and the instruction covers both.
- **The format:** one instruction (if a turn changed what a decision of this
  session's workstream records, supersede it with a decision that says what
  holds now; for one marked outside, say so instead; if its choice still holds,
  as after a refactor, nothing is needed), then one escaped
  `<kunkodo-touched-decision>` element per decision, each once however many
  turns touched it, with its `id`, `workstream`, `outside` when it is, the
  `turns` that touched it and the `files` touched (at most 10, and a count of
  the rest) as attributes, and its choice (at most 300 characters) as its body.
  At most 20 decisions in one prompt; the rest are counted, with a pointer to
  `get_workstream`.
- **It counts for nothing in trust.** It does not change the prompt's origin, so
  it is not an outside event: a decision written in that turn is not flagged,
  and no trust rule comes with it. It is not in the transcript: the engineer
  sees the stale status and the checker's verdict instead.

## Options rejected

- **One deadline for all the lookups.** One workstream that did not answer held
  back the notices of every other.
- **Telling a session to supersede a decision of another workstream.** The
  Coordinator refuses both ways of writing that decision; a report is a write
  the session can make, and reaches the engineer.
- **Leaving decisions of other workstreams out.** The turn did change what they
  rest on; someone who can supersede them should hear of it.

- **An event, or a prompt of its own.** 0003 rejected waking the session: a
  woken turn that touches the same files would be told again.
- **The notice for the first prompt after an asynchronous scan** (this entry's
  first form). A prompt queued before the turn ended went without it, which
  narrows 0003's "next prompt".
- **Giving the touches unfiltered when the Coordinator is away.** Without its
  log the decisions cannot be named, only the boundaries that touched them, and
  some may have been disputed or superseded meanwhile.
- **Waiting for the Coordinator without a bound.** A Coordinator that is down
  would hold every prompt of a session whose turn touched approved work.
- **Dropping the notice when the prompt is dispatched,** as a prompt is
  delivered at most once. A restart between dispatch and the agent taking the
  prompt would lose it; a repeat after an unconfirmed prompt costs one more
  paragraph.
- **A line in the transcript.** The transcript shows what the engineer and the
  agent said; the restart notice is not shown either, and the status and verdict
  are where the engineer looks.
- **In the user's message.** It would read as the engineer's words, and the
  stored prompt would differ from what they sent.

## Rationale

The manager's context is already how both agents are told what the Agent Manager
knows, outside the user's words and the trust of events. Keeping the touches
from the boundary until a prompt carries them is what never waking the session
and never losing them both need; the short wait keeps the notice to what is
still in force without holding a prompt on an absent Coordinator.
