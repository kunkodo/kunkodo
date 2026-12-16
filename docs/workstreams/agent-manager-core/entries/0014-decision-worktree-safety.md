---
id: 01a279b0-6a32-7944-8941-cf2df69a0e7f
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T12:32:14Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 39
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0001-decision-epic-1-scope.md
  - 0010-decision-registered-projects.md
---

## Choice

**Creating.** A session's worktree starts from the commit that is checked out in
the project's folder at that moment, on whatever branch that is. Nothing is
fetched first, and uncommitted changes are not copied. The repository's own
`post-checkout` hook runs, and if it fails, the worktree is kept and the session
shows a notice.

**Removing.** The rule is: prove it is ours, let git refuse, never force, and
when in doubt keep it and say why.

- Each worktree carries a mark with its session's id. Without it, nothing is
  deleted.
- `git worktree remove` is never forced, and no folder is deleted recursively.
- Removal is refused when there are uncommitted or untracked files, an
  unfinished merge, rebase or similar, hidden changes, commits that no branch or
  tag has, or repositories inside the worktree.
- It is also refused while the worktree is registered as a project.
- Files that git ignores, such as `node_modules`, go with the worktree.
- The session's branch is deleted only when another branch, remote branch or tag
  already has its commits.
- Nothing removes a worktree unless a client asks for it. One left over from a
  crash stays on disk too.

**Projects.** A linked worktree is a project of its own, so one repository can
appear as two projects. Bare repositories are refused.

Creating and removing are limited to 2 minutes.

## Options rejected

- **Our own checks, followed by a forced delete.** This was the first version. A
  review found ten ways for it to lose work, for example when a worktree had
  been moved, or a rebase was unfinished.
- **Always deleting the branch, or always keeping it.** The first loses commits,
  and the second leaves one branch behind for every session.
- **Not running the repository's hooks.** Git LFS and similar tools need them.

## Rationale

This code deletes folders and branches in the engineer's own repositories. A
worktree left behind is a nuisance. A deleted one is lost work.

**Known limits:** changes made between the last check and the delete, which can
be several seconds in a very large repository; ignored files; and commits that
only the reflog remembers. A worktree moved by hand stops being a working
checkout, though its files stay. A repository whose hook switches a new worktree
to another branch can only use the shared checkout. Git 2.36 or newer is needed.
