---
name: get-latest-build
description: Reports the latest Chromatic build for this repository's project, on the current branch unless another is named. Use when the user asks what Chromatic thinks of their branch, whether the build passed or is still running, for the build id the accessibility tools need, or right after a push to see whether Chromatic has built the new commit.
---

# Latest Chromatic build

Answer "what is the state of my branch on Chromatic?" with one tool call,
two if the branch has no build or its latest build was skipped.

## Steps

1. Get the project id from `chromatic.config.json` at the repository root. If
   the file is missing or has no `projectId`, follow the `connect-project`
   skill first, then return here.
2. Pick the branch: the one the user named when invoking this skill, otherwise
   the output of `git branch --show-current`.
3. Call `chromatic_get_latest_build` with `projectId` and `branches` set to
   `[<branch>]`.
4. If no build matches, call again without `branches`, say plainly that the
   branch has no build yet, and report the project's latest build instead.
5. Report the build number, status, result, the branch and commit it was built
   from, the change and awaiting-review counts, and `webUrl`. If
   `isSuperseded` is true, say a newer build exists. If the build is still in
   progress, say so rather than reading results into it.

   If the status is `SKIPPED`, do not give its `webUrl`: Chromatic leaves
   skipped builds out of its build lists, so the link leads nowhere useful.
   Say it was skipped and tested nothing, then call
   `chromatic_get_latest_build` again with the same filters (keep `branches`
   out if step 4 dropped it) and `statuses` set to `PASSED`, `PENDING`,
   `ACCEPTED`, `DENIED` and `BROKEN`, the builds that produced results.
   Report that build, with its link, as the last one that ran. If none comes
   back, say no build on this branch has run yet.
6. Compare the build's `commit` with `git rev-parse HEAD`; after a skipped
   build, compare the skipped build's commit, not the fallback's. If they
   differ, say the build is for an older commit. Right after a push the new
   build may not exist yet: do not call `chromatic_get_latest_build` again to
   wait for it. Call `chromatic_wait_for_build` with the branch and the pushed
   commit, and call again while its answer says to. Then report the build it
   returns, or what it says, and do what its answer says next.

Explain the status in one sentence, with what to do next, from
[references/build-states.md](references/build-states.md).

This reports the build, not its test results. When the person asked for
more than the status, such as what the changes are, go on in the same turn
with the skill the status points to: `review-visual-changes` for PENDING,
`fix-broken-stories` for BROKEN, or the `fix-accessibility-violations` skill
for accessibility. To look a build up by its number, use the
`query-chromatic` skill.
