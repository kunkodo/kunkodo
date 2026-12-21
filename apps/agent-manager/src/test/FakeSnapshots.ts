// Snapshots without git, for the session manager and the checker. Only the
// tests import this.
import { Effect, Layer } from "effect"
import { Snapshots } from "../Snapshots.ts"

/**
 * Each snapshot is a new tree, named by its folder and its number, and a
 * diff names the two trees it compares. Between two trees, the `changed`
 * paths changed.
 */
export const fakeSnapshots = (changed: ReadonlyArray<string> = []) =>
  Layer.sync(Snapshots, () => {
    let taken = 0
    return Snapshots.of({
      take: (folder) => Effect.sync(() => ({ tree: `tree ${++taken} of ${folder}`, head: "" })),
      diff: (_folder, from, to) =>
        Effect.succeed({ text: `diff from ${from} to ${to}\n`, dropped: 0 }),
      evidenceDiff: () => Effect.succeed({ files: [], diff: "", cut: false }),
      commits: () => Effect.succeed({ commits: [], cut: false }),
      changedPaths: (_folder, from, to) =>
        Effect.succeed({ paths: new Set(from === to ? [] : changed), cut: false })
    })
  })

export const FakeSnapshots = fakeSnapshots()
