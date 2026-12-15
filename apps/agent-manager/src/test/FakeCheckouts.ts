import type {
  KnownCheckout,
  NotGitRepository,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"
import { SessionCheckouts } from "../SessionCheckouts.ts"

interface Controls {
  /** The worktrees that exist. */
  readonly worktrees: ReadonlySet<string>
  failCreate?: NotGitRepository | WorktreeError
  hookFailure?: string
  failRemove?: WorktreeHasUncommittedChanges | WorktreeError
  /** Makes `create` wait once the worktree exists. */
  holdCreate?: Effect.Effect<void>
  /** Makes `remove` wait once the worktree is gone. */
  holdRemove?: Effect.Effect<void>
}

/** Checkouts that exist only in memory. Set a failure to fail the next call once. */
export class FakeCheckouts extends Context.Service<
  FakeCheckouts,
  SessionCheckouts["Service"] & Controls
>()("kunkodo/agent-manager/FakeCheckouts") {
  static readonly layer = Layer.effect(
    FakeCheckouts,
    Effect.sync(() => {
      const worktrees = new Set<string>()
      const fake: SessionCheckouts["Service"] & Controls = FakeCheckouts.of({
        worktrees,
        create: Effect.fn("FakeCheckouts.create")(function* ({ sessionId, projectPath, type }) {
          if (fake.failCreate) {
            const error = fake.failCreate
            delete fake.failCreate
            return yield* error
          }
          const path = `/data/worktrees/${sessionId}`
          const checkout: KnownCheckout =
            type === "shared"
              ? { type, path: projectPath }
              : { type, path, branch: `kunkodo/${sessionId}`, removed: false }
          if (type === "worktree") worktrees.add(path)
          if (fake.holdCreate) yield* fake.holdCreate
          return {
            checkout,
            hookFailure: fake.hookFailure,
            discard: Effect.sync(() => {
              worktrees.delete(path)
            })
          }
        }),
        remove: Effect.fn("FakeCheckouts.remove")(function* ({ checkout }) {
          if (fake.failRemove) {
            const error = fake.failRemove
            delete fake.failRemove
            return yield* error
          }
          worktrees.delete(checkout.path)
          if (fake.holdRemove) yield* fake.holdRemove
        })
      })
      return fake
    })
  )
}
