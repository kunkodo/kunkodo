---
id: 01a28ee7-fd95-71f0-b2fd-de1739175245
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T15:24:58Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0001-decision-epic-3-scope.md
  - 0016-decision-workstream-at-session-start.md
  - 0022-decision-desktop-workstream-actions.md
  - ../../client/entries/0019-decision-ux-sweep.md
  - packages/ui/src/pages/WorkstreamPage.tsx
  - packages/ui/src/components/workstream/SessionWorkstream.tsx
---

## Choice

How the desktop app's screens show and change workstreams.

- **The sidebar** lists workstreams above the projects, under Active, Backlog
  and Done, the one changed last first in each. Each stage folds under its
  heading (0025). While the Coordinator is unavailable it shows what the cache
  has and one short line that says so.
- **A new workstream** has a title and an optional brief, starts in the backlog,
  and its page opens once the Coordinator answers.
- **The workstream page** has a stage selector beside Edit. A choice saves the
  stage immediately, with its own pending action and feedback. The selector
  shows the latest choice while it is pending and stays available for another
  choice while the Coordinator and feeds are live. The editor changes the title,
  brief and links. A details save and a stage save use the same client edit
  slot, so each waits while the other is sending. The page lists the sessions in
  it, named from the Agent Manager's list or by id when the session is on
  another machine; and the log, oldest first. Each entry names its author, when,
  and its session and turn, with a link to the session when the Agent Manager
  has it. A decision shows its derived status, what supersedes it and what it
  supersedes (each a link within the log), and whether it still needs review.
- **Approve and dispute** are on each decision that is not superseded. Approve
  writes a review with no text at once; Dispute asks for a reason, which may be
  left empty. The engineer's own note is written at the foot of the log.
- **A session's workstream** is shown in a bar under the session's header: a
  link, "None", or "Not known yet", from the attachment feed read with the
  start's outcome: the one the session list carries (0016), else the creation
  reply, kept until the session closes (0022). A session the list does not have
  yet is not known. Attaching, moving and detaching are there. A start that
  definitely wrote nothing says why under "None". An unconfirmed start with no
  attachment on the live feed keeps "Not known yet" and offers "Add to a
  workstream…". The same write attaches or moves to the engineer's choice.
- **The New Session form** offers a new workstream (the default, with an
  optional title, else the session's), an existing one, or none. Choosing an
  existing one needs the Coordinator's list; a new one or none can be chosen
  while it is unavailable, and the outcome is read after the start. Every host
  has a Coordinator (0027), so the choice is always offered.
- **Form limits** follow the protocol: 100,000 UTF-16 code units for notes,
  dispute reasons and briefs, 200 for titles and link labels, 2,048 for link
  targets, and at most 100 links.
- **An edit sends only the fields the engineer edited** in the editor and has
  not saved yet, whatever their values, never a comparison with the record: a
  change the Coordinator made meanwhile to any other field stays. This protects
  only fields the engineer has not edited since their last answered save; a
  field the engineer edits again is sent as the editor holds it, over any change
  made elsewhere meanwhile. The editor, with everything typed in it, stays open
  until the Coordinator answers the save: after a refusal or a lost reply the
  engineer corrects the field or retries, and loses nothing. Its fields stay
  editable while the save is sent. When the save is pressed, the editor keeps
  what it holds as typed, link rows with no address yet included, in the page's
  memory beside the save, so Retry after leaving and coming back compares with
  it too. Answered (at once or after Retry), it closes only if it still holds
  exactly that; else it stays open with the newer changes and says the earlier
  version was saved, and each field that still holds what was submitted is no
  longer counted as edited, so the next Save sends only the fields changed
  since. Retry always sends exactly what was first submitted, under its key, and
  says so when the editor has changed since, compared as typed; the newer
  changes wait for Save, which sends them under a new key. The editor does not
  take changes made elsewhere into fields the engineer has not edited: it shows
  them as they were when it opened, and Save leaves them.
- **Every pending action** keeps its state in the page's memory under its own
  key (a details edit and a stage change per workstream, a review per decision,
  a note per workstream, a membership per session), so leaving and coming back
  finds it. A reply applies only while its idempotency key is the latest there.
  Invalid input shows the protocol's validation message. A refusal is shown with
  the Coordinator's reason. A lost reply offers Retry with exactly the input
  submitted and its key. An answer the feed has not shown within 15 seconds is
  kept, with the identity and cursor the Coordinator gave the write, and settles
  once the feed shows it. Every way an action succeeds (at once, after Retry, or
  shown late) goes through one path, which clears a draft only if it still holds
  what was submitted (a new workstream's title and brief are one draft), and
  opens a new workstream's page only from the form that asked, while it is open
  and no navigation has begun since the submit or Retry.
- **Actions wait while the Coordinator is unreachable or its feeds catch up,**
  Save and Retry included, since the client needs a live feed to confirm a
  write; drafts and retry keys stay.

## Options rejected

- **Stage in the details editor.** A stage change takes opening the form and
  saving it. Keeping the field in both places would also let an older draft
  overwrite a stage selected in the header.
- **Workstreams in a page of their own, not the sidebar.** The design places
  them beside the sessions, and the engineer moves between the two all day.
- **Approve asking for a comment too.** Most approvals have nothing to add, and
  a second click on every decision slows the common case. A comment that matters
  can go in a note.
- **A review form with several targets and a free verdict.** The protocol allows
  one review of many decisions, but nothing in self-hosting needs it yet, and
  per-decision buttons keep the target unambiguous. Backlog.
- **Attach and move on the workstream page.** It needs a session picker over
  every session of every project; the session page already knows its session.
  The workstream page lists its sessions and links to them.
- **Inferring "not in a workstream" from the session list or an empty attachment
  feed.** Both can lag the Coordinator; 0016 and the UX sweep keep that state
  unknown until the feed has caught up with the reply.
- **Forgetting the creation reply once the list brings the session,** as the
  created session is forgotten. The attachment feed can lag the session list,
  and the reply is what keeps the bar at "Not known yet" until then.

## Rationale

The screens are 0001's list, shaped by the UX sweep's rules: a state is shown
only from what the Coordinator has said, every pending action is keyed so a late
reply cannot override a newer choice, and only a lost reply is retried. Keeping
reviews to one decision and membership changes to the session page keeps each
action's target plain while the record moves into Kunkodo.
