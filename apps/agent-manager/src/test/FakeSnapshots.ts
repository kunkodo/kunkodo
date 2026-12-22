// Snapshots without git, for the session manager and the checker. Only the
// tests import this.
import { Effect, Layer } from "effect"
import { Snapshots } from "../Snapshots.ts"

/**
 * Each snapshot is a new tree, named by its folder and its number, and a
 * diff names the two trees it compares. Between two trees, the `changed`
 * paths changed; `hooks.beforeChanged`, when a test sets it, runs before
 * they are given, to put something between the two.
 */
export const fakeSnapshots = (
  changed: ReadonlyArray<string> = [],
  hooks: { beforeChanged?: Effect.Effect<void> } = {}
) =>
  Layer.sync(Snapshots, () => {
    let taken = 0
    return Snapshots.of({
      take: (folder) => Effect.sync(() => ({ tree: `tree ${++taken} of ${folder}`, head: "" })),
      checkoutRepository: () => Effect.succeed(undefined),
      remoteRefs: () => Effect.succeed({}),
      pushed: () => Effect.succeed(new Map()),
      diff: (_folder, from, to) =>
        Effect.succeed({ text: `diff from ${from} to ${to}\n`, dropped: 0 }),
      evidenceDiff: () => Effect.succeed({ files: [], diff: "", cut: false }),
      commits: () => Effect.succeed({ commits: [], cut: false }),
      changedPaths: (_folder, from, to) =>
        (hooks.beforeChanged ?? Effect.void).pipe(
          Effect.as({ paths: new Set(from === to ? [] : changed), cut: false })
        )
    })
  })

export const FakeSnapshots = fakeSnapshots()
