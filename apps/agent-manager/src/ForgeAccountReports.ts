import { Clock, Effect, Layer } from "effect"
import { CoordinatorConnection, type ManagerClient } from "./CoordinatorConnection.ts"
import { retryDelay } from "./FairRetries.ts"
import { ForgeWriteTokens } from "./ForgeWriteTokens.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"

/**
 * Tells the Coordinator which accounts this machine's write tokens are for, so
 * that it knows its member by them (team-coordinator 0007, 0023): each time it
 * is connected to, and when a token is set or removed. Always all of them, so
 * the last report is the whole truth and one that was lost is made good by the
 * next. A report names the revision of the one before it. So one that was sent,
 * never answered and arrives after a later one is refused.
 *
 * It is only ever of what is kept on disk. The ids that tokens from before
 * 0.11.0 lack are found out beside it, and one that was found is a change like
 * any other.
 */
export const ForgeAccountReports = Layer.effectDiscard(
  Effect.gen(function* () {
    const coordinator = yield* CoordinatorConnection
    const tokens = yield* ForgeWriteTokens
    const { accounts: changed } = yield* WorkflowSignals
    // As the Coordinator last said. It says so again when this is wrong, as
    // after a start, at another Coordinator, or once an answer was lost.
    let revision = 0

    /** Whether the Coordinator is to be told again, though nothing changes. */
    const report = Effect.gen(function* () {
      const accounts = yield* tokens.accounts
      const send = (client: ManagerClient) =>
        client.ReportForgeAccounts({ expectedRevision: revision, accounts })
      return yield* coordinator
        .manager((client) =>
          send(client).pipe(
            Effect.catchTag("ForgeAccountsRevisionConflict", (conflict) => {
              revision = conflict.revision
              return send(client)
            })
          )
        )
        .pipe(
          Effect.map((kept) => {
            revision = kept.revision
            return false
          }),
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

    yield* Effect.gen(function* () {
      let failures = 0
      while (true) {
        const againAt = yield* tokens.discover()
        if (againAt === undefined) return
        const now = yield* Clock.currentTimeMillis
        yield* Effect.sleep(Math.max(retryDelay(++failures), againAt - now))
      }
    }).pipe(Effect.forkScoped)
  })
)
