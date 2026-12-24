import { maxForgeAccounts } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { retryDelay } from "./FairRetries.ts"
import { ForgeWriteTokens } from "./ForgeWriteTokens.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"

/**
 * Tells the Coordinator which accounts this machine's write tokens are for, so
 * that it knows its member by them (team-coordinator 0007, 0023): each time it
 * is connected to, and when a token is set or removed. Always all of them, so
 * the last report is the whole truth and one that was lost is made good by the
 * next. One report at a time, so that none overtakes a later one.
 */
export const ForgeAccountReports = Layer.effectDiscard(
  Effect.gen(function* () {
    const coordinator = yield* CoordinatorConnection
    const tokens = yield* ForgeWriteTokens
    const { accounts: changed } = yield* WorkflowSignals

    /** Whether there is more to say later, though nothing changes. */
    const report = Effect.gen(function* () {
      const { accounts, complete } = yield* tokens.accounts()
      return yield* coordinator
        .manager((client) =>
          client.ReportForgeAccounts({ accounts: accounts.slice(0, maxForgeAccounts) })
        )
        .pipe(
          Effect.as(!complete),
          // A Coordinator from before 0.9.0 has no such call. It is asked again
          // when it is next connected to, as after it was replaced.
          Effect.catchDefect(() =>
            Effect.logDebug("The Coordinator did not take the write tokens' accounts").pipe(
              Effect.as(false)
            )
          )
        )
    }).pipe(
      Effect.catch((error) =>
        Effect.logDebug("The write tokens' accounts are to be reported again", error._tag).pipe(
          Effect.as(true)
        )
      )
    )

    yield* Effect.gen(function* () {
      let failures = 0
      yield* changed.await
      while (true) {
        yield* changed.close
        const again = yield* report
        failures = again ? failures + 1 : 0
        yield* again
          ? changed.await.pipe(Effect.timeoutOption(retryDelay(failures)))
          : changed.await
      }
    }).pipe(Effect.forkScoped)
  })
)
