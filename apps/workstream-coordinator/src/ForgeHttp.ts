import { Clock, Duration, Effect, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"

// How the Coordinator asks a forge for something (events-integrations 0004,
// 0010): read-only GETs with the host's token, conditional on what was read
// before, minding what the forge says of its limits. Nothing the forge answers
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
 * read it; `unreachable`, no answer, or the forge's own error; `unexpected`,
 * an answer Kunkodo does not read; `incomplete`, a list that could not be
 * read whole. `message` is Kunkodo's.
 */
export class ForgeRequestFailed extends Schema.TaggedError<ForgeRequestFailed>()(
  "ForgeRequestFailed",
  {
    problem: Schema.Literals(["refused", "not_found", "unreachable", "unexpected", "incomplete"]),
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
}

/** How to reach one forge's API with one token. */
export interface ForgeApi {
  /** The API's root, such as `https://api.github.com`, with no final slash. */
  readonly base: string
  /** How the forge is named in a message, such as `GitHub`. */
  readonly name: string
  readonly token: Redacted.Redacted<string>
  /** The scheme of the `Authorization` header: `Bearer` or `token`. */
  readonly scheme: "Bearer" | "token"
  readonly headers: Readonly<Record<string, string>>
}

/** The longest one request may take, its answer's body included. */
export const requestTimeout = Duration.seconds(30)

/** The most pages of one list read: past it, the reading fails as incomplete. */
export const maxPages = 100

/** How long a secondary limit with no time of its own is waited out, at first. */
export const secondaryWait = 60_000

const wholeNumber = (text: string | undefined) => {
  if (text === undefined || !/^[0-9]{1,15}$/.test(text.trim())) return null
  return Number(text.trim())
}

const failed = (problem: ForgeRequestFailed["problem"], message: string) =>
  new ForgeRequestFailed({ problem, message })

/** An answer, read whole: its status, the headers that matter, and its body. */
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

/**
 * The requests of one connection to a forge. It keeps the last answer to each
 * address with its ETag, and asks again with `If-None-Match`: an unchanged
 * answer (304) costs nothing on GitHub's limit. The cache only saves
 * requests: every reading is made whole from it. It is this connection's, so
 * a new token starts it afresh.
 */
export const makeForgeRequests = (http: HttpClient.HttpClient, api: ForgeApi) => {
  const cache = new Map<
    string,
    {
      readonly etag: string
      readonly body: unknown
      readonly next: string | undefined
      readonly total: number | null
    }
  >()
  let meter: ForgeMeter = { remaining: null, resetAt: null, pollIntervalMillis: null }

  const note = (headers: Exchange["headers"]) => {
    const remaining = wholeNumber(headers["x-ratelimit-remaining"])
    const reset = wholeNumber(headers["x-ratelimit-reset"])
    const poll = wholeNumber(headers["x-poll-interval"])
    meter = {
      remaining: remaining ?? meter.remaining,
      resetAt: reset === null ? meter.resetAt : reset * 1000,
      pollIntervalMillis: poll === null ? meter.pollIntervalMillis : poll * 1000
    }
  }

  /**
   * One GET, with the token, and its answer read whole, all within the
   * timeout. Not sent while a spent limit has not reset.
   */
  const send = Effect.fnUntraced(function* (path: string, etag: string | undefined) {
    const now = yield* Clock.currentTimeMillis
    if (meter.remaining === 0 && meter.resetAt !== null && meter.resetAt > now) {
      return yield* new ForgeRateLimited({ until: meter.resetAt, secondary: false })
    }
    const exchange = yield* HttpClientRequest.get(`${api.base}${path}`).pipe(
      HttpClientRequest.setHeaders({
        ...api.headers,
        authorization: `${api.scheme} ${Redacted.value(api.token)}`,
        "user-agent": "Kunkodo-Workstream-Coordinator",
        ...(etag === undefined ? {} : { "if-none-match": etag })
      }),
      http.execute,
      Effect.mapError(() => failed("unreachable", `${api.name} could not be reached`)),
      Effect.flatMap((response) => {
        const { status } = response
        const readsBody = (status >= 200 && status < 300) || status === 403 || status === 429
        return Effect.map(
          readsBody && status !== 204 ? readBody(response) : Effect.succeed(undefined),
          (body): Exchange => ({ status, headers: response.headers, body })
        )
      }),
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(failed("unreachable", `${api.name} did not answer in time`))
      }),
      // Kunkodo's trace context is not the forge's business.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false)
    )
    note(exchange.headers)
    return exchange
  })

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
    const remaining = wholeNumber(headers["x-ratelimit-remaining"])
    const retryAfter = headers["retry-after"]
    const seconds = wholeNumber(retryAfter)
    const date = retryAfter === undefined ? Number.NaN : Date.parse(retryAfter)
    const retryAt =
      seconds !== null ? now + seconds * 1000 : Number.isNaN(date) ? undefined : Math.max(date, now)
    if (remaining === 0) {
      const reset = wholeNumber(headers["x-ratelimit-reset"])
      const until =
        retryAt ?? (reset !== null && reset * 1000 > now ? reset * 1000 : now + secondaryWait)
      return new ForgeRateLimited({ until, secondary: false })
    }
    if (retryAt !== undefined) return new ForgeRateLimited({ until: retryAt, secondary: true })
    const said = Schema.decodeUnknownOption(RateLimitMessage)(exchange.body)
    const speaksOfLimit = said._tag === "Some" && /rate limit/i.test(said.value.message)
    if (status === 429 || speaksOfLimit) {
      return new ForgeRateLimited({ until: now + secondaryWait, secondary: true })
    }
    return undefined
  })

  /** Fails with what a status other than success or 304 means. */
  const refusal = Effect.fnUntraced(function* (exchange: Exchange, what: string) {
    const { status } = exchange
    if (status === 401) return yield* failed("refused", `${api.name} did not accept the token`)
    const limit = yield* limitOf(exchange)
    if (limit !== undefined) return yield* limit
    if (status === 403) return yield* failed("not_found", `${what} cannot be read with the token`)
    if (status === 404 || status === 410) {
      return yield* failed("not_found", `${what} was not found, or the token cannot read it`)
    }
    if (status >= 500) {
      return yield* failed("unreachable", `${api.name} answered with an error (${status})`)
    }
    return yield* failed("unexpected", `${api.name} answered ${status} for ${what}`)
  })

  const unreadable = (what: string) =>
    failed("unexpected", `${api.name} answered ${what} in a form Kunkodo does not read`)

  /**
   * The next page's path, from a `Link` header: only one under this API's
   * root, so that the token goes nowhere an answer chose.
   */
  const nextPath = (headers: Exchange["headers"], what: string) => {
    const url = nextLink(headers["link"])
    if (url === undefined) return Effect.succeed(undefined)
    if (!url.startsWith(`${api.base}/`)) {
      return Effect.fail(failed("incomplete", `${api.name} named elsewhere for more of ${what}`))
    }
    return Effect.succeed(url.slice(api.base.length))
  }

  /**
   * The JSON at `path`, decoded with `schema`, from the forge or, when it
   * answers 304, from the cache; with the next page's path and the total
   * count the forge gave (`X-Total-Count`), if any. `what` names it in a
   * failure's message. Not `conditional`, it asks for the answer whole.
   */
  const getPage = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    what: string,
    conditional = true
  ) {
    const cached = conditional ? cache.get(path) : undefined
    const exchange = yield* send(path, cached?.etag)
    let page: { body: unknown; next: string | undefined; total: number | null }
    let fromCache = false
    if (exchange.status === 304 && cached !== undefined) {
      // Where the next page is, as it says now, if it says.
      page =
        exchange.headers["link"] === undefined
          ? cached
          : { ...cached, next: yield* nextPath(exchange.headers, what) }
      fromCache = true
    } else if (exchange.status >= 200 && exchange.status < 300) {
      if (exchange.body === undefined) return yield* unreadable(what)
      page = {
        body: exchange.body,
        next: yield* nextPath(exchange.headers, what),
        total: wholeNumber(exchange.headers["x-total-count"])
      }
      const etag = exchange.headers["etag"]
      if (etag === undefined) cache.delete(path)
      else cache.set(path, { etag, ...page })
    } else {
      return yield* refusal(exchange, what)
    }
    const value = yield* Schema.decodeUnknownEffect(schema)(page.body).pipe(
      // The issue would quote the answer.
      Effect.mapError(() => unreadable(what))
    )
    return { value, next: page.next, total: page.total, fromCache }
  })

  /** The JSON at `path`, one answer. */
  const getJson = <A, I>(path: string, schema: Schema.Codec<A, I>, what: string) =>
    Effect.map(getPage(path, schema, what), ({ value }) => value)

  /**
   * Every page of a list, from `path` on by the `Link` headers, and its
   * items. A full page unchanged since it was last read, that named no next
   * page then, is asked again unconditionally: a list that grew may have one
   * now. When the forge gives a total (`totalOf` from a page's body, or
   * `X-Total-Count`), the items must come to it. A list longer than
   * `maxPages`, or that changed while it was read, fails as incomplete: a
   * reading is never made from part of one.
   */
  const getAll = Effect.fnUntraced(function* <A, I, Item>(
    path: string,
    schema: Schema.Codec<A, I>,
    itemsOf: (page: A) => ReadonlyArray<Item>,
    what: string,
    perPage: number,
    totalOf?: (page: A) => number | undefined
  ) {
    const items: Array<Item> = []
    let total: number | undefined
    let next: string | undefined = path
    for (let pages = 0; next !== undefined; pages++) {
      if (pages === maxPages) {
        return yield* failed("incomplete", `${what} has more pages than Kunkodo reads`)
      }
      let page: {
        readonly value: A
        readonly next: string | undefined
        readonly total: number | null
        readonly fromCache: boolean
      } = yield* getPage(next, schema, what)
      if (page.fromCache && page.next === undefined && itemsOf(page.value).length >= perPage) {
        page = yield* getPage(next, schema, what, false)
      }
      items.push(...itemsOf(page.value))
      total = totalOf?.(page.value) ?? page.total ?? total
      next = page.next
    }
    if (total !== undefined && items.length !== total) {
      return yield* failed("incomplete", `${what} changed while it was read`)
    }
    return items
  })

  /**
   * Whether `path` is there: true for 204 or 200, false for 404 and a 403
   * that is not a limit (the token cannot tell), and a failure otherwise.
   */
  const exists = Effect.fnUntraced(function* (path: string, what: string) {
    const exchange = yield* send(path, undefined)
    if (exchange.status === 204 || exchange.status === 200) return true
    if (exchange.status === 404) return false
    if (exchange.status === 403 && (yield* limitOf(exchange)) === undefined) return false
    return yield* refusal(exchange, what)
  })

  return { getJson, getAll, exists, meter: () => meter }
}

export type ForgeRequests = ReturnType<typeof makeForgeRequests>
