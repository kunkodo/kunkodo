# Workstreams

Until Kunkodo can host its own development, its workstreams live here as
markdown. The format follows the workstream and entry model in
[the design doc](../ideas/kunkodo.md), so the records can later be imported into
a Workstream Coordinator rather than translated.

The authoritative rules are the record-format decision entries in
[repo-scaffolding](repo-scaffolding/) (0001–0005; 0004 is superseded by
workstream-coordinator-core 0002), with derived status as
workstream-coordinator-core 0011 settles it. This page is a reader's summary and
gives way to them where the two differ.

## Layout

```
docs/workstreams/
  <slug>/
    workstream.md          # the workstream object: title, brief, stage, links
    entries/
      0001-<kind>-<slug>.md
```

`workstream.md` is the workstream object itself and may be edited (stage, links,
sessions). Entries are immutable: once merged, an entry file is never changed.
Corrections and status changes are new entries.

## Common entry frontmatter

```yaml
id: <UUIDv7>
kind: decision | review | report | note
workstream: <workstream id>
created: <ISO 8601 UTC>
author: { type: person | agent, name: <name> }
recorded_by: { type: agent, name: <name> } # only when an agent transcribes
session: { id: <agent session id>, thread: <T3 thread id>, turn: <n> }
```

`recorded_by` marks a person's verdict given in chat and written down by an
agent (repo-scaffolding 0005). It belongs to these markdown records only: in the
Workstream Coordinator the engineer reviews in the app, an agent never writes a
review (workstream-coordinator-core 0003), and new writes never set it.

## Kinds

- **decision**: body sections **Choice**, **Options rejected**, **Rationale**.
  Extra frontmatter: `authority` (`instructed`, `externally-informed` or
  `own-call`), `source_trust` when externally informed, `needs_review`,
  `supersedes: [ids]` and `links`.
- **review**: a person's verdict on one or more decisions. Extra frontmatter:
  `verdict` (`approve` or `dispute`), `targets: [ids]`, and `recorded_by` when
  an agent transcribes a verdict given in chat.
- **report**: what a session or spike did and found.
- **note**: anything else worth keeping.

## Derived state

Nothing below is written down. It is computed from the entries, in log order, by
the rules of workstream-coordinator-core 0011 (`deriveDecisionStates` in
`packages/protocol`), which this summarises:

- A decision's **status** starts `approved` when a person wrote it and
  `declared` when an agent did.
- The **latest review by a person** wins: `approve` makes it `approved`,
  `dispute` makes it `disputed`; a verdict this build does not know leaves the
  status as it is. Reviews by anyone else count for nothing.
- A later decision that lists it in `supersedes` makes it `superseded`, for
  good: no review changes that, whoever wrote the later decision.
- A check whose stale verdict on it is `upended` makes an `approved` decision
  `stale`: a later turn upended it after its latest approval
  (evidence-pointers-jira 0003). It does nothing to a decision in any other
  status, so superseded and disputed take precedence. A person's approve makes
  it `approved` again, and a dispute or supersede replaces it. An agent
  superseding it opens review on the replacement as it does for an approved
  decision.
- **superseded_by** is the reverse of `supersedes`.
- **needs_review** is open while the decision has a reason for review that no
  person has acted on since (written it, reviewed it with any verdict, or
  superseded it). The reasons are the agent's own flag, an agent's decision
  superseding one that was approved, a check that does not corroborate the
  decision (decision-review 0004 and 0010), a turn that held an event from an
  unvouched author (events-integrations 0005), and a check that found it upended
  (`stale`). A check after a person's review opens it again. A supersede by an
  agent clears the old decision's stale reason and leaves any other reasons open
  (evidence-pointers-jira 0003).
- References to entries that are not earlier decisions, and entries of a kind
  this build does not know, are skipped.
