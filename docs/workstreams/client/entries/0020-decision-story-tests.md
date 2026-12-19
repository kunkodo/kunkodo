---
id: 01a28ca8-d323-7a62-8690-165839abea1e
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-19T04:56:44Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 190
  }
authority: externally-informed
source_trust:
  Storybook's docs on the test syntax and its feature flag; the source of
  Storybook 11.0.6 as installed (`Story.test`, the CSF indexer and the React
  renderer's flag check); and Chromatic Build 18 on the
  spike/story-test-chromatic branch, which showed what Chromatic snapshots;
  Storybook's RFC on removing `.test` (discussion 36374) and issue 37790 with
  its closed pull request 37842
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0007-decision-storybook-setup.md
  - packages/ui/AGENTS.md
  - packages/ui/.storybook/main.ts
  - packages/ui/src/test/storyTest.ts
  - https://storybook.js.org/docs/api/main-config/main-config-features#experimentaltestsyntax
  - https://github.com/storybookjs/storybook/discussions/36374
  - https://github.com/storybookjs/storybook/issues/37790
  - https://github.com/storybookjs/storybook/pull/37842
---

## Choice

How `packages/ui` divides its checks between stories, story tests and unit
tests, on the Storybook setup of 0007.

- **A story is a picture.** It is a state worth reviewing in Chromatic,
  including a component that correctly renders nothing, whose blank snapshot
  shows that nothing renders. Its `play` only brings the component to that
  state, and its name says what is on screen.
- **A check that shows the same picture is a `Story.test` on that story,**
  Storybook's experimental test syntax, turned on with
  `features.experimentalTestSyntax` in `.storybook/main.ts`. Each test is its
  own Vitest test in `pnpm test:storybook`, after its story's `play` and with
  the same accessibility check.
- **Every test opts out of Chromatic's snapshots,** with
  `parameters: { chromatic: { disableSnapshot: true } }`, kept once as
  `noSnapshot` in `src/test/storyTest.ts`. Chromatic snapshots a test entry
  otherwise: Build 18 captured two added tests in both modes, and skipped the
  one that opted out. Each test passes `noSnapshot` itself because there is no
  project-wide default for a story's tests: issue 37790 asks for one, and its
  pull request 37842 was closed on 2026-12-14 while the API is decided.
- **Storybook may remove `.test` in 12.** Its RFC (discussion 36374, opened
  2026-09-21) proposed removing it in 11; its update says it is "no longer
  considering this change for SB 11 and may re-propose for SB 12". The
  replacement it proposes is an automigration of each test to an exported
  `SomeStory.extend({ name, tags: ['test-fn', '!autodocs'], play })`, with
  `tags: { 'test-fn': { defaultFilterSelection: 'exclude' } }` in `main.ts`. So
  the way back is mechanical, and Storybook itself would provide it.
- **Component checks stay in Storybook.** Every component is tested the same
  way, there; only plain logic with no component, as in `lib/`, has unit tests.
- **Written only as a top-level `Story.test("literal name", …)`.** The indexer
  reads that form and no other, so tests cannot be generated in a loop or
  wrapped in a helper call. A test runs its story's `play` first, with the
  test's args, render and parameters, so those overrides must suit that `play`.
- **The installed Storybook skills do not know `.test`.**
  `packages/ui/AGENTS.md` says how to use it and when, and wins where the skills
  differ.

## Options rejected

- **Checks as stories with their snapshots turned off,** as before. Each still
  appears in the sidebar and the docs pages as if it were a state, and a story
  named for a behaviour often ended past the state it should show: its snapshot
  was of something else (`App/Home` was a session page).
- **jsdom and Testing Library in the `ui` Vitest project,** so that more checks
  could be unit tests. A second DOM, without layout, real focus rules or the axe
  check the stories run, would test components differently from how they are
  reviewed.
- **Tests written as exported `SomeStory.extend(...)` stories,** the form the
  RFC would migrate to. They do not nest under their story in the sidebar, and
  each needs its name, tags and a `play` that calls the story's `play` spelled
  out: more verbose for the same result.
- **Playwright tests outside Storybook.** A second harness for the same fakes
  and components, with its own setup, and no picture to review.
- **Waiting for the syntax to become stable.** The stories would keep growing in
  the old shape meanwhile, and converting later costs the same.

## Risks

- **Removal in Storybook 12** (discussion 36374). The pin keeps `.test` until we
  upgrade. If it goes, Storybook's proposed automigration rewrites each test as
  an exported `.extend` story; failing that, the change is mechanical by hand.
- **No default for a story's tests** (issue 37790, pull request 37842 closed). A
  test that forgets `noSnapshot` gets snapshots in Chromatic, at two modes. When
  Storybook offers a project-wide default, `noSnapshot` can go.
- **Parent and test are coupled.** A test runs its story's `play` first, so a
  change to a story's `play` or args can fail its tests rather than the story.

## Rationale

The syntax is experimental in 11.0.6, behind its flag. Storybook is pinned
exactly, so the syntax moves only when the pin does; an upgrade of Storybook
must rerun `pnpm test:storybook` and read the changelog for this flag.

The way back is mechanical. A test is its story's annotations, overridden, and a
`play` that runs the story's `play` and then the test. If the syntax goes, each
test becomes a story again, with that `play`, its overrides, and its snapshot
turned off as now.

With every test opted out, Chromatic takes one snapshot per picture rather than
one per check, and a reviewer sees each state once, under a name that says what
it shows. Keeping component checks in Storybook keeps one way to render a
component in a test: the real browser, the real styles and the accessibility
check.
