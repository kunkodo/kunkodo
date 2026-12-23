---
id: 01a2a4e3-a85d-73bd-b308-c5e35d62fbcc
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T21:51:13Z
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
  - 0005-decision-transcripts-on-the-coordinator.md
  - 0017-decision-whose-a-session-is.md
  - 0021-decision-the-way-to-the-coordinator.md
  - packages/protocol/src/Transcript.ts
  - apps/agent-manager/src/TranscriptUpload.ts
  - apps/workstream-coordinator/src/TranscriptStore.ts
---

## Choice

- **64 KiB per update** in UTF-8 JSON, before the RPC envelope. Shorten text
  leaves in place, including nested tool input, output, prompts and permission
  requests. Preserve the kind, identifiers and tool status. If a known update's
  structure alone is too large, reduce its collections and omit bulky structured
  tool data. Every shortened file path gets its own marker. For an unknown
  update kind or a known kind whose cut forms are invalid, keep a JSON preview
  as a notice at the original cursor. The shortened text marks the omitted JSON
  bytes, and `cut` carries that count on the wire even when whole fields were
  omitted. The Agent Manager's copy is complete.
- **Up to 16 updates and 256 KiB per upload.** Count the escaped JSON array on
  the wire. This leaves room for the RPC envelope within the Coordinator's 16
  MiB socket bound. A batch has its own 60-second timeout, separate from
  discovery. Reads and follow pages hold up to 16 updates. A read with a limit
  of zero samples the head with no update bodies. A follow replays after its
  cursor, then waits for committed writes to that session.
- **One uploader per Agent Manager.** The local update log is the durable queue.
  A new connection reconciles attached heads in bounded pages once, then follows
  attachments on the same connection it uploads on. It starts from the
  Coordinator's head, including a head already imported or a lower one after a
  restore with the same identity. Its confirmed head is the restart checkpoint.
  Attaching a session and appending a local update wake the uploader. The first
  append to an idle session opens a 250 ms window to collect a batch before the
  worker reads. A session with more rows goes behind other due sessions and
  continues without another wait. Completed sessions drop out of the queue, and
  an idle uploader waits on the feed and local signal. Failed batches and broken
  connections back off exponentially.
- **Each cursor is written once.** The Coordinator checks active membership,
  already recorded ownership and current attachment in the upload transaction.
  Uploads use the Coordinator's existing write lock so attachment changes and
  revocation remain serialized with those checks. A batch is contiguous and
  cannot skip past the head. A retry can overlap records that already committed
  and append more. The first committed value at a cursor stays. After a detach
  the retained transcript is readable by members and no further upload commits
  until a new attachment. A move has the same transcript and cursor. Import
  writes the session's ownership and its retained transcript together (step 7).
- **Source selection.** The client uses its Agent Manager's complete transcript
  when the session is there. A definite `SessionNotFound` switches the view to a
  read-only fold of the Coordinator's transcript. Its persisted checkpoint
  resumes on the same Coordinator log when the head still covers it. A failed
  Agent Manager call leaves source selection pending. The teammate identity and
  screen are steps 9 and 10.

## Options rejected

- **Cap at 32 KiB.** This cuts nearly four percent of this machine's Codex tool
  results and more than one percent of Claude's.
- **Cap at 128 KiB.** This doubles the largest update and page while saving
  about 0.3 percentage points of Claude tool results and 0.2 of Codex's.
- **Put transcript rows in the Coordinator change log.** Subscribers to
  workstreams would replay every tool and message chunk of every session they
  could read, even when no transcript is open.
- **Keep attachment state only from session creation.** An engineer can attach a
  session later, move it, or detach it on a client. Asking for current ownership
  and membership covers all those paths and lets a restore be reconciled.
- **Keep a second local queue with a copy of each payload.** The Agent Manager
  log already provides the order and contents for a retry. The Coordinator's
  confirmed heads provide the cursors, including after an import or restore.

## Rationale

The sample was taken on this machine before implementation. The configured or
default data root had no Agent Manager database. Four temporary Agent Manager
databases were available, containing 47 rows in total. Those rows give a check
on the encoded form and are too few to set its tail. The native samples include
each JSONL record from 5,974 Claude files under `~/.claude/projects` and 236
Codex files under `~/.codex/sessions`. Tool results count each Claude
`tool_result` block and each Codex call-output payload, independently of the
JSONL envelope. Byte counts are UTF-8, with nearest-rank percentiles.

| Sample                      |   Count | Median |    p95 |     p99 |   p99.9 |       Max | Over 64 KiB |
| --------------------------- | ------: | -----: | -----: | ------: | ------: | --------: | ----------: |
| Agent Manager `update_json` |      47 |    131 |    529 |   2,231 |   2,231 |     2,231 |           0 |
| Claude JSONL records        | 487,498 |  1,631 | 24,773 | 112,301 | 191,013 | 1,592,496 |       9,923 |
| Claude tool results         |  71,983 |    214 | 10,680 |  35,636 | 402,401 |   681,536 |         497 |
| Codex JSONL records         |  40,765 |    903 | 11,079 |  31,468 |  68,406 |   282,298 |          46 |
| Codex tool results          |   2,338 |  1,294 | 27,563 |  42,925 | 110,499 |   282,135 |           7 |

The native records are proxies for individual updates. Codex streams some tool
results as several smaller chunks, and Claude can emit the same result as a tool
update and a content chunk. A 64 KiB cap keeps over 99% of the sampled tool
results for either agent while bounding a page that contains only large rows.
