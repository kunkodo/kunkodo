---
id: 01a2a5f3-adc2-78d7-9e01-7bb64782af24
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T02:49:00Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0006-decision-import-and-moving-a-machine.md
  - 0017-decision-whose-a-session-is.md
  - 0022-decision-transcript-upload-and-reads.md
  - 0024-decision-workflow-subscriptions-and-events-restated.md
  - apps/workstream-coordinator/src/WorkstreamTransfer.ts
  - apps/desktop/src/main/CoordinatorMove.ts
---

## Choice

**Export.** The first page names the source change log and its head. Entries
come in log order. Attachments and transcript cursors are enumerated in order
within their own pages. Transcript batches have a separate persistent revision,
so that uploads after the first page are left for another export without
changing the page that follows. If the change log or the export index changes,
the Coordinator refuses the continuation and the client can start a new export.
The desktop's main process holds both ends while it copies and reads the local
Agent Manager's pin index as part of the move. The renderer runs the app's
normal clients and owns their feeds.

**Import.** Each request stages one page, capped at 8 MiB. Export pages hold one
entry or library version, or up to 16 attachments, follows or updates. The
staging slot belongs to the proved machine or local principal. Page zero of a
new transfer replaces that owner's previous slot immediately. The final request
applies the complete sequence in one transaction with ordinary change-log
records. Its receipt is replayable for the same transfer until that machine
begins another. An entry keeps its body, dates and original author names. The
solo member's stamps map to the importing member, including a recorded-by stamp
and the library member stamp. An attachment is claimed by the importing machine
as it is written. Entries' session references also go through that ownership
check, including those of detached sessions. A session of another machine's, one
that is in a workstream there, an entry id already there or a different library
version aborts the transaction. The refusal says which, and names the workstream
that has the session, so that the engineer can detach it there and import again.
A library version already present under the same name with the same definition
is reused. A version saved also at its own id and version can be reused by that
key.

A session of the importing machine's that is in no workstream there is taken,
also where it was in one before. Its transcript of then stayed (0022), and both
copies are of the one update log its Agent Manager keeps. So the import skips
the updates up to the last one there, keeping the first value at each cursor,
and adds those after it. Whoever has that transcript open is sent them.

**What a failure says.** Only the final request makes an import, so one that
broke off before it, on either side, is refused with nothing imported. One that
broke off after it is unconfirmed. In the same way a join that fails before the
code is sent, as while the Agent Manager cannot be asked for its name, is
refused and the code is still good.

**What stays.** The receipt in the desktop lists active follows and the event
count by session, and excluded enablements by the session that wrote the pinned
version. Enablements are for a workstream and machine, so the latter session is
provenance. The Coordinator keeps an export index of the version each enablement
pins, including hand-started and turn-started ones. Event subscriptions and the
conflict rule in 0024 still cover event-started versions. The Agent Manager
reports mutations in operation order, and the desktop reconciles the solo
machine's current pins before export, including changes made just before it
switched. The destination gets the library definition and none of that index,
those follows or those events.

**Switching.** The machine label defaults to its hostname. The desktop holds the
selected address and machine id in `desktop/coordinator.json`, and the secret in
the machine credential file. The Agent Manager stops before the selection is
changed. While joined it starts with the selected URL, the renderer proves the
enrolled machine, and the local Coordinator starts only for the duration of an
import read. The page's policy admits the selected address. Returning to solo
removes the selection and secret and resumes the local services. The team's
machine record remains with the admin, who can revoke it. A lost enrolment reply
takes a new code, and an admin revokes the machine it may have left behind.

**Workflows on the machine.** Enablements, feed positions, pending workflow runs
and their outside-write state use the active Coordinator's namespace. Solo keeps
the namespace it already had. A joined desktop's namespace uses its team address
and enrolled machine id. Changing the selection leaves the old state in its
namespace, so it is available if the machine returns to it.

## Options rejected

- **A single upload containing the whole workstream.** A transcript can exceed
  the request limit by itself. Pages allow a large transfer with bounded
  requests and an atomic result.
- **Publishing each page as it arrives.** A late conflict or lost connection
  would leave a partial workstream visible to teammates.
- **Refusing a session whose transcript the team already has.** Nothing removes
  a transcript, so a session used on the team before its solo workstream was
  brought over would keep that workstream out for good.
- **Moving a session that is in a workstream there.** The engineer, or an agent,
  put it there since, and an import should not undo that unasked.
- **Guessing which version an enablement pinned from the library's latest
  version.** The engineer may have declined the latest version. A hand-started
  enablement may also have no subscription from which to infer it.
- **Reusing the active local workflow rows after changing addresses.** The
  imported ids are deliberately the same, so a previous enablement could appear
  active and a pending run could continue against the new Coordinator.

## Rationale

The source snapshot and destination transaction preserve an auditable workstream
while keeping transport requests bounded. Ownership checks keep imported session
records under the same rules as ordinary session writes. Replacing abandoned
staging lets an engineer start over after an interrupted copy. A Coordinator
namespace keeps local workflow state available when the desktop returns to solo,
and the pin index supplies the exact definitions needed to enable again.
