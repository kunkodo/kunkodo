// Snapshots without git, for the session manager and the checker. Only the
// tests import this.
import { Effect, Layer } from "effect"
import { Snapshots } from "../Snapshots.ts"

/**
 * Each snapshot is a new tree, named by its folder and its number, and a
 * diff names the two trees it compares.
 */
export const FakeSnapshots = Layer.sync(Snapshots, () => {
  let taken = 0
  return Snapshots.of({
    take: (folder) => Effect.sync(() => `tree ${++taken} of ${folder}`),
    diff: (_folder, from, to) =>
      Effect.succeed({ text: `diff from ${from} to ${to}\n`, dropped: 0 })
  })
})
