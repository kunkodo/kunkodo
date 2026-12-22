---
id: 01a299ac-9df1-7f26-9e95-ec86572abefa
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T17:35:56Z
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
  - docs/workstreams/decision-review/entries/0010-decision-review-reasons.md
  - docs/workstreams/events-integrations/entries/0017-decision-events-through-the-coordinator-restated.md
  - packages/protocol/src/DecisionStatus.ts
---

## Choice

How the checker's stale verdicts (0003) are written, checked and derived, where
0003 leaves it open:

- **In the check entry,** an optional `stale` list of
  `{ decisionId, verdict: upended | holds, reason }`, distinct and at most 100,
  the reason as a result's (500 characters). A check with no verdicts leaves it
  out, so a check reads as before; one may have verdicts and no results. The
  verdict is open when read.
- **The Coordinator's checks,** in the check's transaction, each refused with
  `InvalidDecisionReference`:
  - **Only a later turn upends.** A verdict never names a decision that the
    checked session wrote in the checked turn or a later one
    (`not_before_checked_turn`): a turn can only upend what was written before
    it. A decision of another session, or of the engineer, is earlier by being
    in the log and approved when the check is written.
  - **Only an approved decision.** It names a decision of the workstream that is
    `approved` there and then, as `deriveDecisionStates` has it over the
    workstream's decisions, reviews and checks (`not_approved`, `stale`). Those
    entries are decoded whole, each with the kind it was written as: one that
    cannot be read, or whose body's type is not that kind (as a damaged
    dispute's, which the open schema would read as a kind of a later version),
    fails the write with `StoreError`, so a damaged dispute never lets a verdict
    through. Values open on read, such as a verdict of a later version, are
    kept; evidence and other kinds are not read.
  - Whether the checker was given that decision is the Agent Manager's to check,
    as it checks a result's decisions (decision-review 0013): the Coordinator
    does not know what it gave.
- **The derivation:** an `upended` verdict on a decision that is `approved` at
  that point in the log makes it `stale` and adds the reason
  `{ type: stale, checkId }`. On any other status it does nothing. `holds`, and
  a verdict this build does not know, change nothing. A person's approve,
  dispute or supersede replaces it and clears the reason, as for any reason. A
  supersede by an agent also clears the old decision's stale reason, as
  superseded takes precedence (0003). Its other reasons stay open. The
  replacement raises `agent_supersede`, as for an approved decision.
- **The event,** `decision_stale`: the workstream, the decision, the check's
  author (the checker's agent), the check's id, the turn that upended it and the
  checker's reason; recorded for every live follower of the decision in the
  check's transaction, with the check as its source, through 5a's path. Rendered
  for the agent as a `<kunkodo-event>` with the decision, the check, the session
  and the turn as attributes and the reason as its body.

## Options rejected

- **Passing over an entry that cannot be read,** as a list does. A dispute or a
  supersede passed over would leave the decision looking approved, and the
  verdict would make it stale against the log.

- **A verdict on a decision that is not approved** taken and ignored. The
  checker was given approved decisions only; one that is no longer approved by
  the time it writes is a race the engineer won, and writing the verdict anyway
  would keep a judgement on a status the engineer has since replaced.
- **An unknown verdict treated as upended,** as an unknown result opens review.
  An unknown result can only add a reason; an unknown verdict would change a
  status the engineer set, from a value this build cannot explain.
- **A stale decision superseded by an agent raising nothing.** The notice asks
  the agent to supersede what it changed, but the engineer approved the
  original, and 0010 has review reopen when an agent replaces an approved
  choice.
- **The event among `DecisionEvent`,** the events a person's review records. The
  page tracks those to show "Tell the agent" on its own forms; a checker's event
  has no form, and would show there as the engineer's.

## Rationale

The Coordinator checks what it can know in the write's transaction, so a verdict
never lands on a decision the engineer has meanwhile disputed or superseded, or
on one already stale. Deriving stale like the other statuses keeps it out of any
stored state, and the event reuses 5a's path so idle sessions are resumed and
closed ones are not.
