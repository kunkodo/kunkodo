---
name: fix-accessibility-violations
description: Finds the accessibility violations a Chromatic build reported, fixes them in the component source, and verifies the fix on the next build. Use when a Chromatic build reports accessibility changes, when CI fails on accessibility (a11y), or when the user asks which stories have accessibility violations or got worse, asks to fix axe or WCAG violations, or asks whether a pushed fix cleared them. Not for the violations a whole branch or library still has; use reduce-accessibility-violations for those.
---

# Fix accessibility violations

Work from the violations a Chromatic build actually found, fix them at the
component source, and confirm the fix on the next build.

## Workflow

Track progress against this checklist:

```
A11y progress:
- [ ] Step 0: Know what a permission refusal looks like
- [ ] Step 1: Find the build for this branch
- [ ] Step 2: List what changed
- [ ] Step 3: Read one violation's diff
- [ ] Step 4: Fix the component
- [ ] Step 5: Verify on the next build
```

### Step 0: Know what a permission refusal looks like

The `chromatic_*` tools are always listed, even when the Chromatic connection
is not allowed to use one. A call it may not make is refused with an error that
names the permission it needs. `chromatic_get_latest_build` needs
`project:read`; `chromatic_list_accessibility_changes` and
`chromatic_get_accessibility_diff` need `build:read`.

When a call is refused for a permission, report the permission the error names
and stop:

> Chromatic refused the call because this connection lacks the `build:read`
> permission. Reconnect Chromatic and approve it again; if the call is still
> refused afterwards, Chromatic does not offer that permission to this
> connection yet.

Do not work around a refusal by reading the component source and inferring what
is probably wrong. That produces a confident answer with nothing behind it,
which is worse for the user than being told the call was refused.

### Step 1: Find the build for this branch

Call `chromatic_get_latest_build` with `projectId`, and `branches` set to the
current branch from `git branch --show-current` — it takes an array.

**Finding the project id.** Read `projectId` from `chromatic.config.json` at
the repository root: Chromatic's setup writes it there and expects the file to
be committed, so it is usually already in front of you. The value may carry a
`Project:` prefix; the tool accepts it either way. If this repository's
`AGENTS.md` records the id as well, either source is fine — they should agree.

If the file is missing or carries no `projectId`, do not guess and do not
derive one from the repository name. Ask the user for a link to the project in
the Chromatic web app (every project URL carries the id as `appId=`) or for the
id from the project's Manage page, then write `chromatic.config.json` so the
next run finds it. The `connect-project` skill is that exact procedure;
follow it, then come back here.

**Check the project type.** Chromatic runs accessibility tests only on
Storybook projects. If you have not already, ask `chromatic_query` for
`project(id: $projectId) { type }` (skip this check if `chromatic_query` is
not available). When `type` is set and is anything other than `STORYBOOK`
(today `PLAYWRIGHT`, `CYPRESS` or `VITEST`), say that Chromatic does not run
accessibility tests for this kind of project, so there are no violations to
read, and stop. Do not suggest turning
accessibility tests on or running another build: neither helps. A null `type`
means the API did not say; carry on. React Native Storybook projects have no
accessibility tests either, and the API cannot tell them apart. If the
Storybook this project builds is a React Native one (its Storybook config or
build script uses `@storybook/react-native`), say that instead of searching
builds. The package merely being installed is not enough: a repository can
hold a web and a native Storybook side by side.

A build has not finished while its status is `ANNOUNCED`, `PUBLISHED`,
`PREPARED` or `IN_PROGRESS`. The accessibility tools then answer that its tests
are not available yet. On this first lookup, say so and stop rather than
working from a partial picture. `PENDING` is a finished build with changes
waiting for review, so carry on. If `isSuperseded` is true, a newer build
exists and the violations may already be gone.

### Step 2: List what changed

Call `chromatic_list_accessibility_changes` with the build id. This returns the
stories whose accessibility results changed in this build, improvements
included — a story whose violations went down needs no work.

If the result says `truncated`, the scan stopped early; call again with `after`
set to `nextCursor` before concluding anything about the build.

Fix regressions, not the whole backlog. A violation accepted in a prior review
is out of scope unless the user asks for it. A story whose violations were all
accepted earlier and did not move is not in this listing at all. That is not a
clean story: if the user asks about it, `chromatic_get_accessibility_diff` in
step 3 still returns its accepted violations.

Each story carries its review status. A story marked `ACCEPTED` was already
signed off by a reviewer in this build, regressions included. On a story's
first snapshot every violation counts as a regression, so this is common. Ask
the user before fixing an accepted story.

### Step 3: Read one violation's diff

Call `chromatic_get_accessibility_diff` with the build id and story id — the
`storyId` field from step 2. Where that field is null the listing falls back to
a test id, which this tool does not accept; skip that entry or open its
`webUrl` instead.

The diff lists every rule with a violation, changed or not. Each rule
separates regression, resolved, and accepted selectors. Fix the regressions.
Accepted selectors were acknowledged in a prior review; leave them unless
asked.

What an answer with no rules means depends on the rendering:

- `no violations` (`rules` is empty): the story is clean at that viewport.
- `no accessibility result` (`rules` is null): the capture or its diff did not
  finish, so nothing is known. Say so, and point at the `webUrl` test page
  rather than calling the story clean.

Work one story at a time. Reading every diff up front fills context with
violations you have not fixed yet.

### Step 4: Fix the component

Map the story back to its source file and fix the underlying markup. Fix the
component, not the story: a violation reproduced by one story is usually present
everywhere that component renders.

Common rules and what they actually mean:

| Rule                 | The real fix                                                |
| -------------------- | ----------------------------------------------------------- |
| `color-contrast`     | Change the theme's color value, not that one component      |
| `button-name`        | Give the control an accessible name, not a `title`          |
| `image-alt`          | Write real alt text; empty `alt=""` only for decoration     |
| `aria-required-attr` | Add the attribute the role requires, or drop the role       |
| `label`              | Associate a real `<label>`; placeholder text is not a label |

Every rule in the diff carries a `helpUrl` pointing at the axe documentation for
it. When a rule is one you do not already know cold, read that page before
changing anything, and cite it when you explain the fix. Axe rules have specific
pass conditions, and a plausible-looking change that does not meet them leaves
the violation in place while looking resolved. Do not invent a remedy for a rule
you have not looked up.

Never silence a violation unless the user explicitly asks for it. Suppression
makes the report green while leaving the page unusable. Do not add, and watch
for already in the code, any of these:

- `enabled: false` for the rule under `parameters.a11y.config.rules`
- `globals.a11y.manual: true` (Storybook 8 and later)
- the older `a11y` parameter that turns checks off, such as
  `a11y: { disable: true }`
- `chromatic: { disableSnapshot: true }`, which also turns off the story's
  visual tests

### Step 5: Verify on the next build

A fix is only confirmed once a new Chromatic build has run against it.

A push is what starts that build, and you push only with the person's yes.
When their own message in this conversation asked you to push the fix, as in
"fix it and push it to the pull request", that request is their yes: commit
the fix and push it to that branch. Otherwise, tell them which files the
commit holds and which branch it goes to, ask, and wait for their answer. If
they would rather push it themselves, wait for them to say it is pushed. On
the default branch, create a branch for the fix and ask before pushing it,
even if they asked for a push.

Right after your own push the new build is `IN_PROGRESS`. That is expected,
not a reason to stop. Call `chromatic_wait_for_build` with the branch and the
pushed commit, and call again while its answer says to. If it says to stop,
tell the person what it says and stop. Do not end the turn and ask the user to
tell you when the build is done.

When it returns the finished build, finish this step first, even if its answer
points to a review. Call `chromatic_get_accessibility_diff` for the same story
with the `id` of the build it returned. The
fix took when the rule shows no regressions and the selectors you fixed are
listed as resolved. The story may still appear in
`chromatic_list_accessibility_changes` with a negative net count: that listing
includes improvements, and an improvement is what a fix looks like.

**There is no step where you accept the test, and you should not look for one.**
Chromatic folds a genuine fix into the baseline automatically: the update needs
no review. Accepting is how a team _defers_ a violation it has not fixed,
so reaching for it after a real fix would be the opposite of what you just did.

If the rule still shows regressions, the fix did not take. Go back to step 3
and read the diff on the new build rather than re-reading the old one.
