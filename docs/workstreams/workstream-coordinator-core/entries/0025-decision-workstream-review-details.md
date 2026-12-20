---
id: 01a2905a-1e1e-7749-b26e-9f256cc88157
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T22:09:14.782Z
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
  - 0024-decision-projects-of-a-workstream.md
---

## Choice

Each sidebar stage heading discloses its workstream list. Active and Backlog
open by default, and Done starts folded. Every heading reads the same way, the
stage and its count, such as “Done (3)”: its chevron shows whether it is open,
and it says so to assistive technology (`aria-expanded`). Done first said “Show
done” or “Hide done,” from a review comment made while it was the only stage
that folded; once every stage folded, that read as inconsistent. Each count
reflects the selected project. Folds stay in app memory across navigation and
filter changes, for as long as the app is open.

The existing-workstream picker sits under its radio in New Session, using the
same indent as the optional title field. Superseded decisions use muted text
with a plain “Superseded” badge and a link to the decision that replaced them.

## Options rejected

- **A separate button for Done.** The stage heading can both name and disclose
  its list, giving each stage one place to open and fold it.
- **Saving folds across restarts.** App memory covers the navigation in this
  review and keeps the default groups easy to find on a fresh launch.
- **Striking out the status.** The strike reads like a correction of the badge
  itself, although “Superseded” describes the decision's current state.

## Rationale

The stage heading keeps the count visible when its list is folded. The session
picker appears with the choice that needs it. The superseded decision remains
readable and its replacement is one click away.
