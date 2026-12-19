---
id: 01a28d6d-51bc-7693-bd11-7e3596de4aff
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T08:31:21Z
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
  - 0013-decision-sessions-and-agent-limits.md
  - 0015-decision-first-prompt-wire-and-retry.md
---

## Choice

The first-prompt request can name no workstream, an existing workstream, or a
new one. For an existing workstream the Agent Manager calls
`AttachStartedSession`. For a new one it calls `CreateSessionWorkstream` with
the supplied title or the session title. The Coordinator attaches and activates
in its own transaction, using the reserved `session-start` key scoped to the
session. Later agent writes use their own keys.

The Agent Manager first commits the session and prompt, then wakes the session
list. If no workstream was chosen, it skips the Coordinator. Otherwise it makes
one attempt through the manager group before dispatching the prompt. Each
connection has up to three seconds to read the token and prove access, then up
to three seconds for the WebSocket RPC, for a worst-case bound of six seconds
for the Coordinator attempt. Both services use `KUNKODO_COORDINATOR_PORT` to
select the loopback port, defaulting to 7430.

The creation reply includes the write's workstream id and cursor, or the reason
it failed. If the reply or process was lost during the write, the result is
`unconfirmed` because the Coordinator may have committed it or may commit it
after the Agent Manager replies. The local transaction records that fallback up
front. A retry returns the recorded outcome and does not send the workstream
write again. The reply describes an operation at creation time. Clients read
current membership from the Coordinator and treat `unconfirmed` as unknown
membership until the attachment feed shows a row. If the feed is live without a
row, the bar still says "Not known yet" and offers Add. The engineer's explicit
choice wins whether the Coordinator needs to attach or move the session. The
reply keeps unfamiliar workstream outcomes and failure reasons, as the Agent
Manager does for other values read from the wire.

The session list carries the same outcome: each `SessionSummary` has an optional
`workstreamStart`, the value the creation reply would give, read from the
creation's row. It is `unconfirmed` from the moment the session is published
until the attempt answers, and the summary is sent again, at a new revision,
once the outcome is recorded. It is absent when no workstream was chosen, and
from an older Agent Manager. So a window that did not create the session, or
opened it from the sidebar before the reply came, reads membership with the
outcome too, and never shows a session still being attached as in no workstream.
The field raises the Agent Manager to 0.4.0. A separate `pending` value was not
added: the durable row cannot tell an attempt under way from one cut off by a
crash, and the client treats both as unknown.

The engineer uses the Coordinator's client group directly to attach, move or
detach an existing session.

## Options rejected

- Creating a new workstream in the client first could leave an empty workstream
  when session creation fails.
- Making the Coordinator a prerequisite for starting sessions would stop local
  work when its token is unavailable or its process is down.
- Automatically trying the attachment again after the first prompt is released
  could move the record after the engineer has already filed or detached the
  session.
- A background connection would keep dialing even when nobody asks for the
  Coordinator. The start operation needs a bounded answer for each write.
- Inferring a starting session's workstream from timing, such as waiting a while
  after the session appears in the list, would show "none" whenever the
  Coordinator is slow, and in every window but the one that created the session.

## Rationale

The Agent Manager owns the session and the Coordinator owns the attachment.
Committing in that order allows local work to continue through an outage, and
the Coordinator never creates a workstream for a failed local creation. The
operation's explicit result lets the client show partial success without
guessing from a session list or a delayed workstream feed.
