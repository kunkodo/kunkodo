import { Clock, Duration, Effect, Redacted, Schema, Semaphore } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse
} from "effect/http"

// How the Coordinator asks a forge for something (events-integrations 0004,
// 0010): read-only GETs with the host's token, conditional on what was read
// before, and the read-only searches Jira takes as a POST
// (evidence-pointers-jira 0013), minding what the forge says of its limits. Nothing the forge answers
// is logged or passed on as it is: a failure says, in Kunkodo's words, what
// went wrong.

/**
 * The forge asked to wait until `until` (milliseconds since the epoch): its
 * rate limit is spent, or it asked to retry after a while. `secondary` is a
 * limit on how fast it is asked (GitHub's secondary limits), which the poller
 * backs off from further each time it comes again.
 */
export class ForgeRateLimited extends Schema.TaggedError<ForgeRateLimited>()("ForgeRateLimited", {
  until: Schema.Number,
  secondary: Schema.Boolean
}) {}

/**
 * A request to the forge did not give what was asked: `refused`, the token
 * was not accepted; `not_found`, the item is not there or the token cannot
 * read it; `invalid`, the forge refused what was asked as malformed (a 400,
 * as Jira answers a search naming an issue it cannot find); `unreachable`,
 * no answer from the host at all; `server_error`, the
 * forge's own error for what was asked; `unexpected`, an answer Kunkodo does
 * not read; `incomplete`, a list that could not be read whole. `message` is
 * Kunkodo's words, from fixed text and values Kunkodo chose (the provider,
 * the host, the item's address, a status code): never from the answer.
 */
export class ForgeRequestFailed extends Schema.TaggedError<ForgeRequestFailed>()(
  "ForgeRequestFailed",
  {
    problem: Schema.Literals([
      "refused",
      "not_found",
      "invalid",
      "unreachable",
      "server_error",
      "unexpected",
      "incomplete"
    ]),
    message: Schema.String
  }
) {}

export type ForgeFailure = ForgeRateLimited | ForgeRequestFailed

/** What the forge last said of its limits, for the Integrations page and the poller. */
export interface ForgeMeter {
  /** Requests left before the limit, or null when it says nothing. */
  readonly remaining: number | null
  /** When the limit resets, or null. */
  readonly resetAt: number | null
  /** The least time it asks between polls (`X-Poll-Interval`), or null. */
  readonly pollIntervalMillis: number | null
  /** Not to be asked before then (`Retry-After`, or a secondary limit), or null. */
  readonly retryAt: number | null
}

/**
 * One host's meter of its limits, shared by every request to it, the token's
 * check included: its requests go one at a time, so each answer's headers
 * update it in the order the requests were sent, as they arrive; and no
 * request is sent while it says to wait. It keeps when the host's next round
 * is due, which a poller started in place of another waits for.
 */
export const makeForgeMeter = () => {
  const permit = Semaphore.makeUnsafe(1)
  let nextPollAt = 0
  let meter: ForgeMeter = {
    remaining: null,
    resetAt: null,
    pollIntervalMillis: null,
    retryAt: null
  }
  /** Until when no request may be sent, if that is still ahead. */
  const blockedUntil = (now: number) => {
    const spent =
      meter.remaining === 0 && meter.resetAt !== null && meter.resetAt > now ? meter.resetAt : 0
    const retry = meter.retryAt !== null && meter.retryAt > now ? meter.retryAt : 0
    const until = Math.max(spent, retry)
    return until > now ? until : undefined
  }
  return {
    read: () => meter,
    note: (headers: Readonly<Record<string, string | undefined>>, now: number) => {
      const remaining = wholeNumber(headers["x-ratelimit-remaining"])
      const reset = resetAtOf(headers["x-ratelimit-reset"])
      const poll = wholeNumber(headers["x-poll-interval"])
      const retryAt = retryAtOf(headers["retry-after"], now)
      meter = {
        remaining: remaining ?? meter.remaining,
        resetAt: reset ?? meter.resetAt,
        pollIntervalMillis: poll === null ? meter.pollIntervalMillis : poll * 1000,
        retryAt: retryAt ?? meter.retryAt
      }
    },
    /** Asks for no request before `until`: a secondary limit with no time of its own. */
    holdUntil: (until: number) => {
      meter = { ...meter, retryAt: Math.max(until, meter.retryAt ?? 0) }
    },
    blockedUntil,
    /** Runs one request: none other to the host meanwhile. */
    oneAtATime: <A, E, R>(request: Effect.Effect<A, E, R>) => permit.withPermits(1)(request),
    /** When the host's next round is due. */
    nextPollAt: () => nextPollAt,
    pollAgainAt: (at: number) => {
      nextPollAt = at
    },
    /** The least wait the forge asks for now: its poll interval, a reset, a retry. */
    leastWait: (now: number) =>
      Math.max(meter.pollIntervalMillis ?? 0, (blockedUntil(now) ?? now) - now)
  }
}

export type ForgeMeterHolder = ReturnType<typeof makeForgeMeter>

/** How to reach one forge's API with one token. */
export interface ForgeApi {
  /** The API's root, such as `https://api.github.com`, with no final slash. */
  readonly base: string
  /** How the forge is named in a message, such as `GitHub`. */
  readonly name: string
  /** None for a public address, which is sent no credentials (a Jira site's `tenant_info`). */
  readonly token: Redacted.Redacted<string> | undefined
  /**
   * The scheme of the `Authorization` header: `Bearer` or `token`, with the
   * token; or `Basic`, with the token as Basic auth's encoded credentials.
   */
  readonly scheme: "Bearer" | "token" | "Basic"
  readonly headers: Readonly<Record<string, string>>
}

/** The longest one request may take, its answer's body included. */
export const requestTimeout = Duration.seconds(30)

/** The most pages of one list read: past it, the reading fails as incomplete. */
export const maxPages = 100

/** How long a secondary limit with no time of its own is waited out, at first. */
export const secondaryWait = 60_000

function wholeNumber(text: string | undefined) {
  if (text === undefined || !/^[0-9]{1,15}$/.test(text.trim())) return null
  return Number(text.trim())
}

/**
 * `X-RateLimit-Reset` as a time: seconds since the epoch (GitHub, Gitea), or
 * a date (Jira).
 */
function resetAtOf(reset: string | undefined) {
  if (reset === undefined) return null
  const seconds = wholeNumber(reset)
  if (seconds !== null) return seconds * 1000
  const date = Date.parse(reset)
  return Number.isNaN(date) ? null : date
}

/** `Retry-After`, in seconds or as a date, as a time. */
function retryAtOf(retryAfter: string | undefined, now: number) {
  if (retryAfter === undefined) return null
  const seconds = wholeNumber(retryAfter)
  if (seconds !== null) return now + seconds * 1000
  const date = Date.parse(retryAfter)
  return Number.isNaN(date) ? null : Math.max(date, now)
}

const failed = (problem: ForgeRequestFailed["problem"], message: string) =>
  new ForgeRequestFailed({ problem, message })

/** An answer, read whole: its status, its headers, and its body. */
interface Exchange {
  readonly status: number
  readonly headers: Readonly<Record<string, string | undefined>>
  /** The JSON of a success, or of a refusal for limits; otherwise none. */
  readonly body: unknown
}

/** The next page's address in a `Link` header, if it names one. */
const nextLink = (link: string | undefined) => {
  if (link === undefined) return undefined
  for (const [, url, rel] of link.matchAll(/<([^>]*)>\s*;\s*rel="?([^";,]+)"?/g)) {
    if (rel === "next") return url
  }
  return undefined
}

const readBody = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(Effect.orElseSucceed(() => undefined))

const RateLimitMessage = Schema.Struct({ message: Schema.String })

/** What a request sends: a GET, or a POST of a JSON body. */
type Ask = { readonly method: "GET" } | { readonly method: "POST"; readonly body: unknown }

const get: Ask = { method: "GET" }

/**
 * The requests of one connection to a forge, metered by its host's meter.
 * A single object's answer is kept with its ETag and asked again with
 * `If-None-Match`: an unchanged answer (304) costs nothing on GitHub's limit,
 * and is used as a fresh one. Lists are always read whole, never from the
 * cache. The cache is this connection's, so a new token starts it afresh;
 * each answer in it is kept for the items it was read for, and dropped once
 * none of them is polled (`forgetAllBut`).
 */
export const makeForgeRequests = (
  http: HttpClient.HttpClient,
  api: ForgeApi,
  meter: ForgeMeterHolder
) => {
  const cache = new Map<
    string,
    { readonly etag: string; readonly body: unknown; readonly items: Set<string> }
  >()
  const root = new URL(`${api.base}/`)

  /**
   * One GET, with the token, and its answer read whole, all within the
   * timeout. Not sent while the meter says to wait; the meter is updated as
   * soon as the answer's headers arrive, before its body is read.
   */
  const send = (path: string, etag: string | undefined, what: string, ask: Ask = get) =>
    meter.oneAtATime(
      Effect.gen(function* () {
        const blocked = meter.blockedUntil(yield* Clock.currentTimeMillis)
        if (blocked !== undefined) {
          return yield* new ForgeRateLimited({ until: blocked, secondary: false })
        }
        return yield* request(path, etag, what, ask)
      })
    )

  /**
   * The request and its answer. Waiting for the answer to start is the
   * host's trouble (`unreachable`); a body that does not finish in time is
   * the item's (`server_error`), and its headers have counted already.
   */
  const request = (path: string, etag: string | undefined, what: string, ask: Ask) =>
    (ask.method === "GET"
      ? HttpClientRequest.get(`${api.base}${path}`)
      : HttpClientRequest.post(`${api.base}${path}`).pipe(
          HttpClientRequest.bodyJsonUnsafe(ask.body)
        )
    ).pipe(
      HttpClientRequest.setHeaders({
        ...api.headers,
        ...(api.token === undefined
          ? {}
          : { authorization: `${api.scheme} ${Redacted.value(api.token)}` }),
        "user-agent": "Kunkodo-Workstream-Coordinator",
        ...(etag === undefined ? {} : { "if-none-match": etag })
      }),
      http.execute,
      Effect.mapError(() => failed("unreachable", `${api.name} could not be reached`)),
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(failed("unreachable", `${api.name} did not answer in time`))
      }),
      Effect.tap((response) =>
        Effect.map(Clock.currentTimeMillis, (now) => meter.note(response.headers, now))
      ),
      Effect.flatMap((response) => {
        const { status } = response
        const readsBody = (status >= 200 && status < 300) || status === 403 || status === 429
        return Effect.map(
          readsBody && status !== 204 ? readBody(response) : Effect.succeed(undefined),
          (body): Exchange => ({ status, headers: response.headers, body })
        ).pipe(
          Effect.timeoutOrElse({
            duration: requestTimeout,
            orElse: () =>
              Effect.fail(
                failed("server_error", `${api.name} did not finish its answer for ${what}`)
              )
          })
        )
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      // Kunkodo's trace context is not the forge's business.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false)
    )

  /**
   * Whether the answer is a refusal for limits, and until when (GitHub's
   * primary and secondary limits): `Retry-After`; a spent limit until its
   * reset; or a refusal whose message speaks of a rate limit, which is read
   * to tell it from a lack of access but never passed on.
   */
  const limitOf = Effect.fnUntraced(function* (exchange: Exchange) {
    const { status, headers } = exchange
    if (status !== 403 && status !== 429) return undefined
    const now = yield* Clock.currentTimeMillis
    const retryAt = retryAtOf(headers["retry-after"], now) ?? undefined
    const remaining = wholeNumber(headers["x-ratelimit-remaining"])
    const resetAt = resetAtOf(headers["x-ratelimit-reset"])
    const reset = resetAt !== null && resetAt > now ? resetAt : undefined
    const said = Schema.decodeUnknownOption(RateLimitMessage)(exchange.body)
    const speaksOfLimit = said._tag === "Some" && /rate limit/i.test(said.value.message)
    // The limit is spent: none remaining, or, where the forge counts none
    // (Jira), a 429 that says when it resets.
    const spent = remaining === 0 || (remaining === null && status === 429 && reset !== undefined)
    if (!spent && retryAt === undefined && status !== 429 && !speaksOfLimit) return undefined
    // One deadline, for the error and the meter alike.
    const until = retryAt ?? (spent ? reset : undefined) ?? now + secondaryWait
    meter.holdUntil(until)
    return new ForgeRateLimited({ until, secondary: !spent })
  })

  /** Fails with what a status other than success or 304 means. */
  const refusal = Effect.fnUntraced(function* (exchange: Exchange, what: string) {
    const { status } = exchange
    if (status === 401) return yield* failed("refused", `${api.name} did not accept the token`)
    if (status === 400)
      return yield* failed("invalid", `${api.name} refused what was asked of ${what}`)
    const limit = yield* limitOf(exchange)
    if (limit !== undefined) return yield* limit
    if (status === 403) return yield* failed("not_found", `${what} cannot be read with the token`)
    if (status === 404 || status === 410) {
      return yield* failed("not_found", `${what} was not found, or the token cannot read it`)
    }
    if (status >= 500) {
      return yield* failed("server_error", `${api.name} answered ${status} for ${what}`)
    }
    return yield* failed("unexpected", `${api.name} answered ${status} for ${what}`)
  })

  const unreadable = (what: string) =>
    failed("unexpected", `${api.name} answered ${what} in a form Kunkodo does not read`)

  /**
   * The next page's path, from a `Link` header: the address parsed and
   * normalised first, then taken only when it is at this API's origin and
   * under its root, so that the token goes nowhere an answer chose.
   */
  const nextPath = (headers: Exchange["headers"], what: string) => {
    const link = nextLink(headers["link"])
    if (link === undefined) return Effect.succeed(undefined)
    const elsewhere = failed("incomplete", `${api.name} named elsewhere for more of ${what}`)
    if (!URL.canParse(link)) return Effect.fail(elsewhere)
    const url = new URL(link)
    if (
      url.origin !== root.origin ||
      url.username !== "" ||
      url.password !== "" ||
      !url.pathname.startsWith(root.pathname)
    ) {
      return Effect.fail(elsewhere)
    }
    return Effect.succeed(`/${url.pathname.slice(root.pathname.length)}${url.search}`)
  }

  const decode = <A, I>(schema: Schema.Codec<A, I>, body: unknown, what: string) =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      // The issue would quote the answer.
      Effect.mapError(() => unreadable(what))
    )

  /**
   * The JSON of one object at `path`, from the forge, or from the cache on a
   * 304. `item` is the address of the item it is read for, which keeps its
   * answer in the cache while that item is polled.
   */
  const getJson = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    what: string,
    item?: string
  ) {
    const cached = cache.get(path)
    const exchange = yield* send(path, cached?.etag, what)
    if (exchange.status === 304 && cached !== undefined) {
      if (item !== undefined) cached.items.add(item)
      return yield* decode(schema, cached.body, what)
    }
    if (exchange.status < 200 || exchange.status >= 300) return yield* refusal(exchange, what)
    if (exchange.body === undefined) return yield* unreadable(what)
    const etag = exchange.headers["etag"]
    if (etag === undefined || item === undefined) cache.delete(path)
    else cache.set(path, { etag, body: exchange.body, items: new Set([item]) })
    return yield* decode(schema, exchange.body, what)
  })

  /**
   * Drops every cached answer read for no item in `polled`: an answer is
   * kept only while an item it was read for is polled (evidence-pointers-jira
   * 0013, the backlog of events-integrations 0010).
   */
  const forgetAllBut = (polled: ReadonlySet<string>) => {
    for (const [path, cached] of cache) {
      for (const item of cached.items) if (!polled.has(item)) cached.items.delete(item)
      if (cached.items.size === 0) cache.delete(path)
    }
  }

  /** How many answers the cache holds: for tests. */
  const cached = () => cache.size

  /**
   * The JSON answer to a POST of `body` at `path`: a read that takes its
   * question as a body, as Jira's searches do. Never cached.
   */
  const postJson = Effect.fnUntraced(function* <A, I>(
    path: string,
    body: unknown,
    schema: Schema.Codec<A, I>,
    what: string
  ) {
    const exchange = yield* send(path, undefined, what, { method: "POST", body })
    if (exchange.status < 200 || exchange.status >= 300) return yield* refusal(exchange, what)
    if (exchange.body === undefined) return yield* unreadable(what)
    return yield* decode(schema, exchange.body, what)
  })

  /**
   * Every page of a list, from `path` on by the `Link` headers, each asked
   * in full. The total the first page gives (`totalOf` from its body, or
   * `X-Total-Count`) must be every page's, and the items must come to it. A
   * list longer than `maxPages`, or that changed while it was read, fails as
   * incomplete: a reading is never made from part of one.
   */
  const getAll = Effect.fnUntraced(function* <A, I, Item>(
    path: string,
    schema: Schema.Codec<A, I>,
    itemsOf: (page: A) => ReadonlyArray<Item>,
    what: string,
    totalOf?: (page: A) => number | undefined
  ) {
    const changed = failed("incomplete", `${what} changed while it was read`)
    const items: Array<Item> = []
    let total: number | null | undefined
    let next: string | undefined = path
    for (let pages = 0; next !== undefined; pages++) {
      if (pages === maxPages) {
        return yield* failed("incomplete", `${what} has more pages than Kunkodo reads`)
      }
      const exchange: Exchange = yield* send(next, undefined, what)
      if (exchange.status < 200 || exchange.status >= 300) {
        return yield* refusal(exchange, what)
      }
      if (exchange.body === undefined) return yield* unreadable(what)
      const page: A = yield* decode(schema, exchange.body, what)
      const pageTotal = totalOf?.(page) ?? wholeNumber(exchange.headers["x-total-count"])
      if (total === undefined) total = pageTotal
      else if (pageTotal !== total) return yield* changed
      items.push(...itemsOf(page))
      next = yield* nextPath(exchange.headers, what)
    }
    if (total !== undefined && total !== null && items.length !== total) return yield* changed
    return items
  })

  /**
   * Whether `path` is there: true for 204 or 200, false for 404 and a 403
   * that is not a limit (the token cannot tell), and a failure otherwise.
   */
  const exists = Effect.fnUntraced(function* (path: string, what: string) {
    const exchange = yield* send(path, undefined, what)
    if (exchange.status === 204 || exchange.status === 200) return true
    if (exchange.status === 404) return false
    if (exchange.status === 403 && (yield* limitOf(exchange)) === undefined) return false
    return yield* refusal(exchange, what)
  })

  return { getJson, postJson, getAll, exists, forgetAllBut, cached }
}

export type ForgeRequests = ReturnType<typeof makeForgeRequests>
