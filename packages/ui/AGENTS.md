# AGENTS.md: `@kunkodo/ui`

`@kunkodo/ui` (`packages/ui`): the shared React application, with its stories.
What follows adds to the root `AGENTS.md`; the layout is in `README.md`.

## Story, test or unit test

Every component is tested the same way, in Storybook: a component check is never
a unit test. Before writing a check, ask what the snapshot would show.

- **A new picture** (a state worth reviewing in Chromatic, including a component
  that correctly renders nothing) is a story. Its `play` only brings the
  component to that state, and its name says what is on screen.
- **The same picture as an existing story** is a `.test` on that story, named
  for the behaviour, with snapshots off (the shared annotations in `src/test/`).
  Put related checks in one test: each test repeats the story's render, `play`
  and accessibility check.
- **Plain logic with no component** is a unit test next to its file.

Write `.test` as a top-level `Story.test("literal name", …)`: Storybook finds no
other form. Keep checks that tests depend on out of a story's `play`, and keep a
test's overrides compatible with that `play`.

A test runs its story's `play` first, with the test's args, render and
parameters. Pass `noSnapshot` from `src/test/storyTest.ts` as the annotations,
spread together with any args or render the test overrides:
`Story.test("…", { ...noSnapshot, render }, fn)`. The syntax is experimental;
decision 0020 in `docs/workstreams/client` says why it is used and how to undo
it.

The skills in `.agents/skills/` do not know `.test`. Where they differ, this
file wins. The `write-stories` skill's "one story per state" applies to distinct
pictures only.

Stories may import from `src/test/`, an exception to the root rule that only
tests do: `held.ts` (a mock whose calls wait until the story settles them) and
`appStory.tsx` (the whole app over a fake client and host made afresh for each
render) are there for them.

If you start a dev server for the `ui-review` skill, stop it when you are done.
