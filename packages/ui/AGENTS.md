# AGENTS.md: `@kunkodo/ui`

`@kunkodo/ui` (`packages/ui`): the shared React application, with its stories.
What follows adds to the root `AGENTS.md`; the layout is in `README.md`.

## Exports

`src/index.ts` exports only `mount`, the app as a host starts it, and the types
of the contract that host implements (`HostConfig` and what it names). Hosts
import nothing else; the app's components stay internal.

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

A test that sets parameters spreads them too:
`parameters: { ...noSnapshot.parameters, app }`. Without that, the test's
`parameters` replace `noSnapshot`'s and Chromatic snapshots the test.

The skills in `.agents/skills/` do not know `.test`. Where they differ, this
file wins. The `write-stories` skill's "one story per state" applies to distinct
pictures only.

Stories may import from `src/test/`, an exception to the root rule that only
tests do: `held.ts` (a mock whose calls wait until the story settles them) and
`appStory.tsx` (the whole app over a fake client and host made afresh for each
render) are there for them.

`held` settles only the latest call. For several calls pending at once, set
`mockImplementation` inside the test; Storybook restores mocks before each story
and test. Spread `appStory` on each story, not on `meta`. A test can override
parts of `parameters.app`: plain objects merge, and functions and arrays
replace. A story that hosts whole-app tests waits in its `play` for something
every test's client shares.

`ConnectionState.test.tsx` and `Markdown.test.tsx` are component checks written
before this rule, as unit tests; the backlog folds them into the stories.

If you start a dev server for the `ui-review` skill, stop it when you are done.
