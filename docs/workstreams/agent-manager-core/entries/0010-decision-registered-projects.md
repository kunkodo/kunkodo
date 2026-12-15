---
id: 01a2774f-138b-791b-b601-7dacc3994d6b
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T01:26:40Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 7
  }
authority: instructed
needs_review: true
supersedes: []
links:
  - 0001-decision-epic-1-scope.md
---

## Choice

The Agent Manager keeps registered projects, and a session is started on a
project, not on a bare path. This adds projects to epic 1's scope (0001).

The operator named the requirement: "Yes, we want registered projects." The
shape below is the agent's reading of it:

- A project is a git repository on this machine: an id (UUIDv7), a name and the
  repository's path. It lives in the Agent Manager's SQLite database (0020) and
  is local to that Agent Manager.
- `ClientManagerRpcs` gains calls to register, list and remove a project.
  Registering checks that the path is a git repository. Removing a project hides
  it and keeps its record (0011), never touches the repository, and is refused
  while the project has open sessions.
- Creating a session takes a project id. By default the Agent Manager creates
  the session's worktree in its data directory, on a new branch
  `kunkodo/<session id>`; the shared-checkout option runs the session in the
  project's own path.

## Options rejected

- **A repository path passed on each session create, with no registry.** The
  agent's recommendation, to keep the epic small. The operator chose registered
  projects.
- **Projects held by the Workstream Coordinator.** The Coordinator does not
  exist until epic 3, and a path is only meaningful on one machine. Whether a
  project later gains an identity shared across machines is left to that epic.

## Rationale

A registry gives the client something to list and pick from, and gives sessions
a stable thing to belong to, rather than repeating a path the client must
remember.
