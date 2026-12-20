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
import { Clock, Context, Duration, Effect, FiberMap, Layer, Semaphore } from "effect"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { EventStore } from "./EventStore.ts"
import type { ForgeFailure } from "./ForgeHttp.ts"
import { type ForgeConnection, ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens, integrationKeyString, type StoredForgeToken } from "./ForgeTokens.ts"

/** How polling at a host goes, as the Integrations page shows it. */
interface HostState {
  status: IntegrationStatus
  lastPolledAt: number | null
  rateLimitRemaining: number | null
  /** Rounds that failed in a row: each waits twice as long as the last. */
  failures: number
}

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

/**
 * The integrations with forges (events-integrations 0004): the engineer's
 * tokens, and a poller for each host that has one. Each host is polled by a
 * fiber of its own, started with the Coordinator and with each token set,
 * and stopped when its token is removed or the Coordinator stops. A round
 * reads every item at the host worth polling (`followedForgeItems`), hands
 * each changed reading to the store (`refreshForgeItem`), and waits the
 * interval, what the forge asks, or longer after failures.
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
          failures: 0
        }
        states.set(name, fresh)
        return fresh
      }

      /**
       * Polls one item: reads it, and hands the reading to the store unless
       * nothing was read anew since the last reading the store kept. A
       * reading based on a version no longer kept is read again, once, on
       * the version kept now.
       */
      const pollItem = Effect.fnUntraced(function* (
        connection: ForgeConnection,
        versions: Map<string, number>,
        item: ForgeItemRef
      ) {
        const read = yield* connection.readItem(item)
        const known = versions.get(item.url)
        // Unchanged since a reading the store kept: nothing to do.
        if (known !== undefined && !read.fresh) return
        const storedVersion = Effect.map(
          events.readForgeItem(item.url),
          (stored) => stored?.version ?? null
        )
        const basedOn = known !== undefined ? known : yield* storedVersion
        // Forgotten until kept: a failure below reads the store again.
        versions.delete(item.url)
        const fetchedAt = yield* Clock.currentTimeMillis
        const kept = yield* events.refreshForgeItem({ ...read.reading, fetchedAt, basedOn }).pipe(
          Effect.catchTag("StaleForgeReading", () =>
            Effect.gen(function* () {
              const current = yield* storedVersion
              const again = yield* connection.readItem(item)
              return yield* events.refreshForgeItem({
                ...again.reading,
                fetchedAt: yield* Clock.currentTimeMillis,
                basedOn: current
              })
            })
          )
        )
        versions.set(item.url, kept.version)
      })

      /**
       * One round at a host: every item worth polling there, in turn. A
       * refused token, an unreachable forge or its limit ends the round; an
       * item that cannot be read is passed over. Answers how long to wait.
       */
      const pollRound = Effect.fnUntraced(function* (
        key: IntegrationKey,
        connection: ForgeConnection,
        versions: Map<string, number>
      ) {
        const state = stateOf(key)
        const items = (yield* events.followedForgeItems.pipe(
          Effect.catchTag("StoreError", () => Effect.succeed([]))
        ))
          .filter((url) => sameKey(integrationKeyOf(url), key))
          .flatMap((url) => {
            const item = forgeItemRefOf(url)
            return item === undefined ? [] : [item]
          })
        yield* connection.startRound
        let failure: ForgeFailure | undefined
        for (const item of items) {
          const outcome = yield* pollItem(connection, versions, item).pipe(
            Effect.as(undefined),
            Effect.catchTags({
              ForgeRequestFailed: (error) => Effect.succeed(error),
              ForgeRateLimited: (error) => Effect.succeed(error),
              // The store's own failure, logged there: the item is read
              // again next round.
              StoreError: () => Effect.succeed(undefined),
              StaleForgeReading: () => Effect.succeed(undefined)
            })
          )
          if (outcome === undefined) continue
          failure ??= outcome
          if (outcome._tag === "ForgeRateLimited") failure = outcome
          if (outcome._tag === "ForgeRateLimited" || outcome.problem !== "not_found") break
        }
        const now = yield* Clock.currentTimeMillis
        const meter = yield* connection.meter
        state.lastPolledAt = now
        state.rateLimitRemaining = meter.remaining
        const spentUntil =
          meter.remaining === 0 && meter.resetAt !== null && meter.resetAt > now
            ? meter.resetAt
            : undefined
        if (failure?._tag === "ForgeRateLimited" || spentUntil !== undefined) {
          const until = failure?._tag === "ForgeRateLimited" ? failure.until : (spentUntil ?? now)
          state.status = { type: "rate_limited", until }
          return Math.max(until - now, interval)
        }
        if (failure !== undefined) {
          state.failures += 1
          state.status = { type: "failing", reason: failure.message }
          yield* Effect.logWarning(`Polling ${providerName(key)} failed: ${failure.message}`)
          return Math.min(
            interval * 2 ** Math.min(state.failures - 1, 20),
            Math.max(Duration.toMillis(maxBackoff), interval)
          )
        }
        state.failures = 0
        state.status = { type: "ok" }
        return Math.max(interval, meter.pollIntervalMillis ?? 0)
      })

      /** Polls a host with its token, round after round, until stopped. */
      const pollHost = Effect.fnUntraced(function* (stored: StoredForgeToken) {
        const connection = yield* provider.connect(stored)
        // The version of each item's reading the store last kept, as this
        // poller saw it.
        const versions = new Map<string, number>()
        while (true) {
          const wait = yield* pollRound(stored.key, connection, versions)
          yield* Effect.sleep(Duration.millis(wait))
        }
      })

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

      const setToken = Effect.fn("Integrations.setToken")(function* (
        key: IntegrationKey,
        token: typeof ForgeToken.Type
      ) {
        const login = yield* provider.whoAmI(key, token).pipe(Effect.mapError(rejected(key)))
        const stored = { key, login, token }
        return yield* changes.withPermits(1)(
          Effect.gen(function* () {
            yield* tokens.set(stored)
            states.delete(integrationKeyString(key))
            // In place of the host's last poller, with its token's cache.
            yield* FiberMap.run(pollers, integrationKeyString(key), pollHost(stored))
            return view(stored)
          })
        )
      })

      const removeToken = Effect.fn("Integrations.removeToken")(function* (key: IntegrationKey) {
        yield* changes.withPermits(1)(
          Effect.gen(function* () {
            yield* tokens.remove(key)
            yield* FiberMap.remove(pollers, integrationKeyString(key))
            states.delete(integrationKeyString(key))
          })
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

      for (const stored of yield* tokens.list) {
        yield* FiberMap.run(pollers, integrationKeyString(stored.key), pollHost(stored))
      }

      return Integrations.of({ setToken, removeToken, list })
    })
  )
}
