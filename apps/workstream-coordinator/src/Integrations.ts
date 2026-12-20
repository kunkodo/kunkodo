import {
  type ForgeItemRef,
  forgeItemRefOf,
  type ForgeToken,
  ForgeTokenRejected,
  type HostWithoutToken,
  type Integration,
  type IntegrationKey,
  integrationKeyOf,
  type IntegrationStatus,
  type StoreError
} from "@kunkodo/protocol"
import { Cause, Clock, Context, Duration, Effect, FiberMap, Layer, Semaphore } from "effect"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { EventStore } from "./EventStore.ts"
import { type ForgeFailure, ForgeRateLimited, secondaryWait } from "./ForgeHttp.ts"
import { type ForgeConnection, ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens, integrationKeyString, type StoredForgeToken } from "./ForgeTokens.ts"

/** How polling at a host goes, as the Integrations page shows it. */
interface HostState {
  status: IntegrationStatus
  lastPolledAt: number | null
  rateLimitRemaining: number | null
  /** Rounds that failed in a row: each waits twice as long as the last. */
  failures: number
  /** Secondary limits met in a row: each is waited out twice as long. */
  limits: number
}

/** What went wrong in a round, in Kunkodo's words; or the forge's limit. */
type Trouble = ForgeRateLimited | { readonly reason: string; readonly hostWide: boolean }

/** The longest a host that keeps failing waits between rounds. */
export const maxBackoff = Duration.hours(1)

const providerName = (key: IntegrationKey) => (key.provider === "github" ? "GitHub" : key.host)

const sameKey = (a: IntegrationKey | undefined, b: IntegrationKey) =>
  a !== undefined && a.provider === b.provider && a.host === b.host

/** Why a token was not kept, in Kunkodo's words. */
const rejected = (key: IntegrationKey) => (failure: ForgeFailure) =>
  new ForgeTokenRejected({
    ...key,
    problem:
      failure._tag === "ForgeRateLimited"
        ? "rate_limited"
        : failure.problem === "not_found"
          ? "refused"
          : failure.problem,
    message:
      failure._tag === "ForgeRateLimited"
        ? `${providerName(key)} asked to wait before it is asked again`
        : failure.problem === "not_found"
          ? `${providerName(key)} did not accept the token`
          : failure.message
  })

const doubling = (base: number, times: number, cap: number) =>
  Math.min(base * 2 ** Math.min(Math.max(times - 1, 0), 20), Math.max(cap, base))

/**
 * The integrations with forges (events-integrations 0004, 0010): the engineer's
 * tokens, and a poller for each host that has one. Each host is polled by a
 * fiber of its own, started with the Coordinator and with each token set,
 * and stopped when its token is removed or the Coordinator stops. A round
 * reads every item at the host worth polling (`followedForgeItems`), hands
 * each whole reading to the store (`refreshForgeItem`), which records what
 * changed, and waits the interval, what the forge asks, or longer after
 * failures. A round that ends unexpectedly is reported and started again
 * after a wait.
 */
export class Integrations extends Context.Service<
  Integrations,
  {
    setToken(
      key: IntegrationKey,
      token: typeof ForgeToken.Type
    ): Effect.Effect<Integration, ForgeTokenRejected | StoreError>
    removeToken(key: IntegrationKey): Effect.Effect<void, StoreError>
    readonly list: Effect.Effect<
      {
        readonly integrations: ReadonlyArray<Integration>
        readonly hostsWithoutToken: ReadonlyArray<HostWithoutToken>
      },
      StoreError
    >
  }
>()("kunkodo/workstream-coordinator/Integrations") {
  static readonly layer = Layer.effect(
    Integrations,
    Effect.gen(function* () {
      const { forgePollInterval } = yield* CoordinatorConfig
      const interval = Duration.toMillis(forgePollInterval)
      const events = yield* EventStore
      const tokens = yield* ForgeTokens
      const provider = yield* ForgeProvider
      const pollers = yield* FiberMap.make<string>()
      const states = new Map<string, HostState>()
      // A token kept and its poller started, or both stopped, one at a time.
      const changes = yield* Semaphore.make(1)

      const stateOf = (key: IntegrationKey) => {
        const name = integrationKeyString(key)
        const found = states.get(name)
        if (found !== undefined) return found
        const fresh: HostState = {
          status: { type: "ok" },
          lastPolledAt: null,
          rateLimitRemaining: null,
          failures: 0,
          limits: 0
        }
        states.set(name, fresh)
        return fresh
      }

      const storedVersion = (url: string) =>
        Effect.map(events.readForgeItem(url), (stored) => stored?.version ?? null)

      /**
       * Polls one item: the version kept is read first, then the forge, and
       * the whole reading is handed to the store, which records only what
       * changed. A reading based on a version no longer kept is read again,
       * once, on the version kept now.
       */
      const pollItem = Effect.fnUntraced(function* (
        connection: ForgeConnection,
        item: ForgeItemRef
      ) {
        const basedOn = yield* storedVersion(item.url)
        const reading = yield* connection.readItem(item)
        yield* events
          .refreshForgeItem({ ...reading, fetchedAt: yield* Clock.currentTimeMillis, basedOn })
          .pipe(
            Effect.catchTag("StaleForgeReading", () =>
              Effect.gen(function* () {
                const current = yield* storedVersion(item.url)
                const again = yield* connection.readItem(item)
                return yield* events.refreshForgeItem({
                  ...again,
                  fetchedAt: yield* Clock.currentTimeMillis,
                  basedOn: current
                })
              })
            )
          )
      })

      /** What went wrong with one item, as a trouble of the round. */
      const itemTrouble = (connection: ForgeConnection, item: ForgeItemRef) =>
        pollItem(connection, item).pipe(
          Effect.as(undefined),
          Effect.catchTags({
            ForgeRequestFailed: (error) =>
              Effect.succeed<Trouble>({
                reason: error.message,
                // Without the token or the forge, no other item can be read.
                hostWide: error.problem === "refused" || error.problem === "unreachable"
              }),
            ForgeRateLimited: (error) => Effect.succeed<Trouble>(error),
            StoreError: () =>
              Effect.succeed<Trouble>({
                reason: `Kunkodo could not keep what it read of ${item.url}`,
                hostWide: false
              }),
            // Another reading was kept meanwhile, twice: read again next round.
            StaleForgeReading: () => Effect.succeed(undefined)
          }),
          Effect.catchDefect((defect) =>
            Effect.logError(`Reading ${item.url} failed unexpectedly`, defect).pipe(
              Effect.as<Trouble>({
                reason: `Reading ${item.url} failed unexpectedly`,
                hostWide: false
              })
            )
          )
        )

      /**
       * One round at a host: every item worth polling there, in turn. A
       * refused token, an unreachable forge or its limit ends the round; any
       * other item's trouble is noted and the next item read. Answers how
       * long to wait.
       */
      const pollRound = Effect.fnUntraced(function* (
        key: IntegrationKey,
        connection: ForgeConnection
      ) {
        const state = stateOf(key)
        let trouble: Trouble | undefined
        const followed = yield* events.followedForgeItems.pipe(
          Effect.catchTag("StoreError", () => {
            trouble = { reason: "Kunkodo could not read which items to poll", hostWide: true }
            return Effect.succeed([])
          })
        )
        const items = followed
          .filter((url) => sameKey(integrationKeyOf(url), key))
          .flatMap((url) => {
            const item = forgeItemRefOf(url)
            return item === undefined ? [] : [item]
          })
        yield* connection.startRound
        for (const item of items) {
          const found = yield* itemTrouble(connection, item)
          if (found === undefined) continue
          if (trouble === undefined || found instanceof ForgeRateLimited) trouble = found
          if (found instanceof ForgeRateLimited || found.hostWide) break
        }
        const now = yield* Clock.currentTimeMillis
        const meter = yield* connection.meter
        state.lastPolledAt = now
        state.rateLimitRemaining = meter.remaining
        // The least wait the forge asks for, whatever the outcome.
        const least = Math.max(interval, meter.pollIntervalMillis ?? 0)
        const backoff = Duration.toMillis(maxBackoff)
        const spent =
          meter.remaining === 0 && meter.resetAt !== null && meter.resetAt > now
            ? meter.resetAt
            : undefined
        if (trouble instanceof ForgeRateLimited || spent !== undefined) {
          let wait = (trouble instanceof ForgeRateLimited ? trouble.until : (spent ?? now)) - now
          if (trouble instanceof ForgeRateLimited && trouble.secondary) {
            state.limits += 1
            wait = Math.max(wait, doubling(secondaryWait, state.limits, backoff))
          }
          wait = Math.max(wait, least)
          state.status = { type: "rate_limited", until: now + wait }
          return wait
        }
        state.limits = 0
        if (trouble !== undefined) {
          state.failures += 1
          state.status = { type: "failing", reason: trouble.reason }
          yield* Effect.logWarning(`Polling ${providerName(key)} failed: ${trouble.reason}`)
          return Math.max(doubling(interval, state.failures, backoff), least)
        }
        state.failures = 0
        state.status = { type: "ok" }
        return least
      })

      /**
       * Polls a host with its token, round after round, until stopped. A
       * round that ends unexpectedly is reported on the status, without what
       * went wrong, and the poller waits as after a failure and goes on.
       */
      const pollHost = Effect.fnUntraced(function* (stored: StoredForgeToken) {
        const connection = yield* provider.connect(stored)
        while (true) {
          const wait = yield* pollRound(stored.key, connection).pipe(
            Effect.catchCause((cause) => {
              // Stopped on purpose: let it stop.
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
              return Effect.gen(function* () {
                yield* Effect.logError(
                  `Polling ${providerName(stored.key)} stopped unexpectedly`,
                  cause
                )
                const state = stateOf(stored.key)
                state.failures += 1
                state.lastPolledAt = yield* Clock.currentTimeMillis
                state.status = {
                  type: "failing",
                  reason: `Polling ${providerName(stored.key)} stopped unexpectedly, and starts again`
                }
                return doubling(interval, state.failures, Duration.toMillis(maxBackoff))
              })
            })
          )
          yield* Effect.sleep(Duration.millis(wait))
        }
      })

      /** Starts the host's poller, in place of the one it had. */
      const startPolling = (stored: StoredForgeToken) =>
        FiberMap.run(
          pollers,
          integrationKeyString(stored.key),
          // Interruptible, though started where a token's change is not.
          Effect.interruptible(pollHost(stored))
        )

      const view = (stored: StoredForgeToken): Integration => {
        const state = stateOf(stored.key)
        return {
          ...stored.key,
          login: stored.login,
          status: state.status,
          lastPolledAt: state.lastPolledAt,
          rateLimitRemaining: state.rateLimitRemaining
        }
      }

      /**
       * Checks the token, keeps it, and starts its poller in place of the
       * last, one change at a time from the check on: a later removal cannot
       * be undone by an earlier check. Once the check has answered, keeping
       * and starting run whole.
       */
      const setToken = Effect.fn("Integrations.setToken")(function* (
        key: IntegrationKey,
        token: typeof ForgeToken.Type
      ) {
        return yield* changes.withPermits(1)(
          Effect.gen(function* () {
            const account = yield* provider.whoAmI(key, token).pipe(Effect.mapError(rejected(key)))
            const stored = { key, login: account.login, userId: account.id, token }
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                yield* tokens.set(stored)
                states.delete(integrationKeyString(key))
                yield* startPolling(stored)
                return view(stored)
              })
            )
          })
        )
      })

      /** Forgets the token and stops its poller, whole once begun. */
      const removeToken = Effect.fn("Integrations.removeToken")(function* (key: IntegrationKey) {
        yield* changes.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* tokens.remove(key)
              yield* FiberMap.remove(pollers, integrationKeyString(key))
              states.delete(integrationKeyString(key))
            })
          )
        )
      })

      const list = Effect.gen(function* () {
        const stored = yield* tokens.list
        const withToken = new Set(stored.map(({ key }) => integrationKeyString(key)))
        const without = new Map<string, HostWithoutToken>()
        for (const url of yield* events.followedForgeItems) {
          const key = integrationKeyOf(url)
          if (key === undefined || withToken.has(integrationKeyString(key))) continue
          without.set(integrationKeyString(key), key)
        }
        return {
          integrations: stored.map(view),
          hostsWithoutToken: [...without.values()]
        }
      }).pipe(Effect.withSpan("Integrations.list"))

      for (const stored of yield* tokens.list) yield* startPolling(stored)

      return Integrations.of({ setToken, removeToken, list })
    })
  )
}
