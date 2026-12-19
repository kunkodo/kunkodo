---
id: 01a2904b-9075-78dc-8d0b-e0c45543aafd
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T21:53:21Z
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
  - 0023-decision-workstream-screens.md
  - ../../agent-manager-core/entries/0010-decision-registered-projects.md
  - ../../client/entries/0019-decision-ux-sweep.md
  - packages/ui/src/lib/workstreamProjects.ts
  - packages/ui/src/components/shell/Sidebar.tsx
  - packages/ui/src/components/workstream/WorkstreamProjects.tsx
---

## Choice

How the app shows which projects a workstream touches, and which workstreams
touch a project.

- **Derived, not stored.** A workstream touches a project when one of its
  sessions, open or closed, is in it: the Coordinator's attachments (with the
  engineer's pending moves, as the workstream page lists its sessions) joined in
  the page with the Agent Manager's sessions and projects
  (`projectsOfWorkstreams`). No protocol change; the Coordinator knows nothing
  of projects.
- **The workstream page** has a Projects section above its sessions: each
  project's name, how many of the workstream's sessions are in it, and a link to
  start a session there (the app has no page per project). A removed project is
  named with no link; a project the Agent Manager has not listed is shown as "A
  project not known yet" with the end of its id; sessions the Agent Manager does
  not have are counted on a line of their own.
- **The sidebar** gets a project filter in the Workstreams heading, "All
  projects" by default. Narrowed to a project, the section lists the workstreams
  with a session in it, with each stage counting only those; a project none
  touches says "No workstreams in …". The filter offers every project a session
  can start in, and a removed one while a workstream touches it. It is kept
  while the app is open, not saved. The project chosen stays chosen, and offered
  by the name it had, until the engineer changes it, even after it leaves what
  the filter offers: "All projects" is always in reach, and no change of status
  resets the engineer's choice.
- **While either feed is not live** (the Coordinator's attachments, the Agent
  Manager's session list), the page says the list may be incomplete instead of
  "None yet", and the narrowed sidebar says "Still reading sessions…" instead of
  "No workstreams in …".

## Options rejected

- **Each project's workstreams under it in the sidebar.** It repeats a
  workstream once per project it touches, beside the Workstreams section that
  already lists it, and doubles the length of a sidebar the engineer scrolls all
  day.
- **The project names on each workstream row.** The rows are narrow and already
  truncate titles; a workstream touching three projects has no room for their
  names, and finding a project's workstreams still means reading every row.
- **A page per project with its workstreams.** The app has none (projects live
  on one list page), and the engineer moves between workstreams in the sidebar;
  a page would take them away from it for a question the sidebar can answer.
- **Storing the association on the Coordinator.** A project's id is local to one
  Agent Manager (agent-manager-core 0010), so a stored project would mean
  nothing on another machine and could disagree with the sessions; it waits for
  an identity shared across machines (backlog).
- **Resetting the filter when its project leaves the list.** A project can leave
  it for a moment, as when the Agent Manager's list reloads after a reconnect,
  and the engineer would find the sidebar changed under them, against the UX
  sweep's rule that a status change never overrides their choice.
- **Treating an empty or short set as final while a feed catches up.** Both
  feeds can lag; the UX sweep keeps a state unknown until the data that decides
  it has arrived.

## Rationale

Sessions already carry their project and the Coordinator already knows each
session's workstream, so the mapping costs no new record that could disagree
with either. A filter changes nothing in the sidebar until it is used, keeps one
row per workstream, and answers "the workstreams for this repository" directly,
for one engineer on several projects as much as for a team later.
