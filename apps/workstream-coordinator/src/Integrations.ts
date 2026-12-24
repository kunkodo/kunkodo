import {
  type ForgeItemRef,
  forgeItemRefOf,
  anyJiraSite,
  type JiraSites,
  noJiraSites,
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
import {
  type ForgeFailure,
  type ForgeMeterHolder,
  ForgeRateLimited,
  makeForgeMeter,
  secondaryWait
} from "./ForgeHttp.ts"
import { type ForgeConnection, ForgeProvider } from "./ForgeProvider.ts"
import {
  ForgeTokens,
  integrationKeyString,
  jiraSitesOf,
  type StoredForgeToken
} from "./ForgeTokens.ts"
import type { JiraCloudIdUnknown } from "./Jira.ts"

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

/**
 * The item kept at `url`, and the integration that reads it, by exact
 * identity (evidence-pointers-jira 0013): the item whose address by its parts
 * alone is `url` itself, as the sites known now read it, else as a Jira
 * site's, else as a forge's. A Jira issue's is exactly
 * `https://<host>/browse/KEY-N` and a forge item's
 * `<scheme>//<host>/<owner>/<repo>/<kind>/<id>`, so no item kept as one is
 * ever read as the other: a Gitea's issue in a repository `browse/OPS-4`
 * stays a Gitea's when its host is added as a site, and a site whose token
 * was removed is still the one its issues need. None when no reading names
 * `url` itself.
 */
const keptItemOf = (
  url: string,
  sites: JiraSites
): { readonly item: ForgeItemRef; readonly key: IntegrationKey } | undefined => {
  for (const as of [sites, anyJiraSite, noJiraSites]) {
    const item = forgeItemRefOf(url, as)
    if (item?.url !== url) continue
    const key = integrationKeyOf(url, as)
    if (key !== undefined && key.provider === item.forge.provider) return { item, key }
  }
  return undefined
}

/** Why a token was not kept, in Kunkodo's words. */
const rejected = (key: IntegrationKey) => (failure: ForgeFailure | JiraCloudIdUnknown) => {
  const name = providerName(key)
  if (failure._tag === "JiraCloudIdUnknown") {
    return new ForgeTokenRejected({
      ...key,
      problem: "cloud_id_needed",
      message: `The cloudId of ${key.host} could not be read: give it with the token`
    })
  }
  if (failure._tag === "ForgeRateLimited") {
    return new ForgeTokenRejected({
      ...key,
      problem: "rate_limited",
      message: `${name} asked to wait before it is asked again`
    })
  }
  switch (failure.problem) {
    case "refused":
    case "not_found":
      return new ForgeTokenRejected({
        ...key,
        problem: "refused",
        message: `${name} did not accept the token`
      })
    case "unreachable":
    case "server_error":
      return new ForgeTokenRejected({ ...key, problem: "unreachable", message: failure.message })
    default:
      return new ForgeTokenRejected({ ...key, problem: "unexpected", message: failure.message })
  }
}

const doubling = (base: number, times: number, cap: number) =>
  Math.min(base * 2 ** Math.min(Math.max(times - 1, 0), 20), Math.max(cap, base))

/**
 * The integrations with forges and Jira sites (events-integrations 0004, 0010;
 * evidence-pointers-jira 0013, 0014): the engineer's tokens, and a poller for
 * each host that has one. A host is one provider's: a Gitea's token and a Jira
 * site's are never both kept for it. Each host is polled by a
 * fiber of its own, started with the Coordinator and with each token set,
 * and stopped when its token is removed or the Coordinator stops. A round
 * reads every item at the host worth polling (`followedForgeItems`), hands
 * each whole reading to the store (`refreshForgeItem`), which records what
 * changed, and waits the interval, what the forge asks, or longer after
 * failures. A round that ends unexpectedly is reported and started again
 * after a wait. The pollers, their hosts' states and the meters of their
 * limits are this process's alone: a second one would poll everything twice
 * (`SingleProcess`).
 */
export class Integrations extends Context.Service<
  Integrations,
  {
    /**
     * A Jira site's token comes with its account's email, and its cloudId
     * when the engineer gives one (evidence-pointers-jira 0013).
     */
    setToken(
      key: IntegrationKey,
      token: typeof ForgeToken.Type,
      jira?: { readonly email?: string | undefined; readonly cloudId?: string | undefined }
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
      // The Jira sites the tokens add, as recognised at each round.
      const jiraSites: Effect.Effect<JiraSites> = Effect.map(
        tokens.list,
        (stored) => new Set(jiraSitesOf(stored))
      )
      const states = new Map<string, HostState>()
      // One meter of each host's limits, whatever token asks it.
      const meters = new Map<string, ForgeMeterHolder>()
      const meterOf = (key: IntegrationKey) => {
        const name = integrationKeyString(key)
        const found = meters.get(name) ?? makeForgeMeter()
        meters.set(name, found)
        return found
      }
      // The pollers run in the service's context: its logger, not a caller's.
      const own = yield* Effect.context<never>()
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
        // Not changed since its reading was kept, as the connection knows.
        if (reading === undefined) return
        yield* events
          .refreshForgeItem({ ...reading, fetchedAt: yield* Clock.currentTimeMillis, basedOn })
          .pipe(
            Effect.catchTag("StaleForgeReading", () =>
              Effect.gen(function* () {
                const current = yield* storedVersion(item.url)
                const again = yield* connection.readItem(item)
                if (again === undefined) return
                return yield* events.refreshForgeItem({
                  ...again,
                  fetchedAt: yield* Clock.currentTimeMillis,
                  basedOn: current
                })
              })
            )
          )
        yield* connection.kept(item)
      })

      /**
       * What went wrong with one item, as a trouble of the round, in
       * Kunkodo's words: from fixed text and values it chose, never from an
       * answer. An error of the item's own (not found, the forge's error for
       * it, an answer it cannot read, the store's) is the item's: the round
       * goes on. Only a refused token, a host that cannot be reached, or a
       * limit is the host's.
       */
      const itemTrouble = (connection: ForgeConnection, item: ForgeItemRef) =>
        pollItem(connection, item).pipe(
          Effect.as(undefined),
          Effect.catchTags({
            ForgeRequestFailed: (error) =>
              Effect.succeed<Trouble>({
                reason: error.message,
                hostWide: error.problem === "refused" || error.problem === "unreachable"
              }),
            ForgeRateLimited: (error) => Effect.succeed<Trouble>(error),
            StoreError: () =>
              Effect.succeed<Trouble>({
                reason: `Kunkodo could not keep what it read of ${item.url}`,
                hostWide: false
              }),
            // Its site's token was removed meanwhile: not an item now.
            ForgeItemNotRecognised: () => Effect.succeed(undefined),
            // Another reading was kept meanwhile, twice: read again next round.
            StaleForgeReading: () => Effect.succeed(undefined)
          }),
          Effect.catchDefect(() => {
            const reason = `Reading ${item.url} failed unexpectedly`
            return Effect.logError(reason).pipe(Effect.as<Trouble>({ reason, hostWide: false }))
          })
        )

      /**
       * One round at a host: every item worth polling there, in turn. A
       * refused token, an unreachable host or a limit ends the round; any
       * other item's trouble is noted and the next item read. Answers how
       * long to wait: never less than what the forge asks.
       */
      const pollRound = Effect.fnUntraced(function* (
        key: IntegrationKey,
        connection: ForgeConnection,
        meter: ForgeMeterHolder
      ) {
        const state = stateOf(key)
        let trouble: Trouble | undefined
        const followed = yield* events.followedForgeItems.pipe(
          Effect.catchTag("StoreError", () => {
            trouble = { reason: "Kunkodo could not read which items to poll", hostWide: true }
            return Effect.succeed([])
          })
        )
        const sites = yield* jiraSites
        const items = followed.flatMap((url) => {
          const kept = keptItemOf(url, sites)
          return kept !== undefined && sameKey(kept.key, key) ? [kept.item] : []
        })
        yield* connection.startRound(items)
        for (const item of items) {
          const found = yield* itemTrouble(connection, item)
          if (found === undefined) continue
          // A limit, or the host's trouble, is the round's reason over any item's.
          if (trouble === undefined || found instanceof ForgeRateLimited || found.hostWide)
            trouble = found
          if (found instanceof ForgeRateLimited || found.hostWide) break
        }
        const now = yield* Clock.currentTimeMillis
        state.lastPolledAt = now
        state.rateLimitRemaining = meter.read().remaining
        const backoff = Duration.toMillis(maxBackoff)
        let wait: number
        if (trouble instanceof ForgeRateLimited) {
          wait = trouble.until - now
          if (trouble.secondary) {
            state.limits += 1
            wait = Math.max(wait, doubling(secondaryWait, state.limits, backoff))
          }
        } else {
          state.limits = 0
          if (trouble !== undefined) {
            state.failures += 1
            yield* Effect.logWarning(`Polling ${providerName(key)} failed: ${trouble.reason}`)
            wait = doubling(interval, state.failures, backoff)
          } else {
            state.failures = 0
            wait = interval
          }
        }
        // What the forge asks, whatever the outcome.
        wait = Math.max(wait, interval, meter.leastWait(now))
        const blocked = meter.blockedUntil(now)
        // Items left for a later round: not every item was read, so not ok.
        const behind = yield* connection.deferred
        state.status =
          trouble instanceof ForgeRateLimited || blocked !== undefined
            ? { type: "rate_limited", until: now + wait }
            : trouble !== undefined
              ? { type: "failing", reason: trouble.reason }
              : behind > 0
                ? {
                    type: "failing",
                    reason: `Catching up: ${behind} ${behind === 1 ? "item" : "items"} at ${key.host} that failed before ${behind === 1 ? "is" : "are"} read again a few each round`,
                    catchingUp: { items: behind }
                  }
                : { type: "ok" }
        return wait
      })

      /**
       * Polls a host with its token, round after round, until stopped. A
       * round that ends unexpectedly is reported on the status in Kunkodo's
       * words, and the poller waits as after a failure, and at least what the
       * forge asks, and goes on.
       */
      const pollHost = Effect.fnUntraced(function* (stored: StoredForgeToken) {
        const meter = meterOf(stored.key)
        const connection = yield* provider.connect(stored, meter)
        // In place of another poller: not before its next round was due.
        const due = meter.nextPollAt() - (yield* Clock.currentTimeMillis)
        if (due > 0) yield* Effect.sleep(Duration.millis(due))
        while (true) {
          const wait = yield* pollRound(stored.key, connection, meter).pipe(
            Effect.catchCause((cause) => {
              // Stopped on purpose: let it stop.
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
              return Effect.gen(function* () {
                const reason = `Polling ${providerName(stored.key)} stopped unexpectedly, and starts again`
                yield* Effect.logError(reason)
                const state = stateOf(stored.key)
                const now = yield* Clock.currentTimeMillis
                state.failures += 1
                state.lastPolledAt = now
                state.status = { type: "failing", reason }
                return Math.max(
                  doubling(interval, state.failures, Duration.toMillis(maxBackoff)),
                  meter.leastWait(now)
                )
              })
            })
          )
          meter.pollAgainAt((yield* Clock.currentTimeMillis) + wait)
          yield* Effect.sleep(Duration.millis(wait))
        }
      })

      /**
       * Starts the host's poller, in place of the one it had: in the
       * service's own context, not the caller's, interruptible though started
       * where a token's change is not.
       */
      const startPolling = (stored: StoredForgeToken) =>
        FiberMap.run(
          pollers,
          integrationKeyString(stored.key),
          Effect.interruptible(pollHost(stored)).pipe(Effect.provideContext(own))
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
        token: typeof ForgeToken.Type,
        jira?: { readonly email?: string | undefined; readonly cloudId?: string | undefined }
      ) {
        return yield* changes.withPermits(1)(
          Effect.gen(function* () {
            // A host is one provider's: a Gitea's or a Jira site's, not both.
            const other = (yield* tokens.list).find(
              (stored) => stored.key.host === key.host && stored.key.provider !== key.provider
            )
            if (other !== undefined) {
              return yield* new ForgeTokenRejected({
                ...key,
                problem: "other_provider",
                message: `${key.host} has a ${other.key.provider === "jira" ? "Jira site's" : "Gitea's"} token already: remove it first`
              })
            }
            const stored = yield* provider
              .whoAmI({ key, token, email: jira?.email, cloudId: jira?.cloudId }, meterOf(key))
              .pipe(Effect.mapError(rejected(key)))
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
        const sites = new Set(jiraSitesOf(stored))
        for (const url of yield* events.followedForgeItems) {
          const key = keptItemOf(url, sites)?.key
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
