import { Clock, Duration, Effect, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"

// How the Coordinator asks a forge for something (events-integrations 0004):
// read-only GETs with the host's token, conditional on what was read before,
// minding what the forge says of its limits. Nothing the forge answers is
// logged or passed on as it is: a failure says, in Kunkodo's words, what
// went wrong.

/**
 * The forge asked to wait until `until` (milliseconds since the epoch): its
 * rate limit is spent, or it asked to retry after a while.
 */
export class ForgeRateLimited extends Schema.TaggedError<ForgeRateLimited>()("ForgeRateLimited", {
  until: Schema.Number
}) {}

/**
 * A request to the forge did not give what was asked: `refused`, the token
 * was not accepted; `not_found`, the item is not there or the token cannot
 * read it; `unreachable`, no answer, or the forge's own error; `unexpected`,
 * an answer Kunkodo does not read. `message` is Kunkodo's.
 */
export class ForgeRequestFailed extends Schema.TaggedError<ForgeRequestFailed>()(
  "ForgeRequestFailed",
  {
    problem: Schema.Literals(["refused", "not_found", "unreachable", "unexpected"]),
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

/** The longest one request may take. */
const requestTimeout = Duration.seconds(30)

const header = (response: HttpClientResponse.HttpClientResponse, name: string) => {
  const value = response.headers[name]
  return typeof value === "string" ? value : undefined
}

const wholeNumber = (text: string | undefined) => {
  if (text === undefined || !/^[0-9]{1,15}$/.test(text.trim())) return null
  return Number(text.trim())
}

/**
 * When a forge that refused for its limits allows the next request: after
 * `Retry-After` (seconds, or a date), else at `X-RateLimit-Reset` (seconds
 * since the epoch), else in a minute.
 */
const waitUntil = (response: HttpClientResponse.HttpClientResponse, now: number) => {
  const retryAfter = header(response, "retry-after")
  const seconds = wholeNumber(retryAfter)
  if (seconds !== null) return now + seconds * 1000
  const date = retryAfter === undefined ? Number.NaN : Date.parse(retryAfter)
  if (!Number.isNaN(date)) return Math.max(date, now)
  const reset = wholeNumber(header(response, "x-ratelimit-reset"))
  if (reset !== null && reset * 1000 > now) return reset * 1000
  return now + 60_000
}

const failed = (problem: ForgeRequestFailed["problem"], message: string) =>
  new ForgeRequestFailed({ problem, message })

/**
 * The requests of one connection to a forge. It keeps the last answer to each
 * address with its ETag, and asks again with `If-None-Match`: an unchanged
 * answer (304) costs nothing on GitHub's limit, and is said to be not
 * `fresh`. The cache is this connection's, so a new token starts it afresh.
 */
export const makeForgeRequests = (http: HttpClient.HttpClient, api: ForgeApi) => {
  const cache = new Map<string, { readonly etag: string; readonly body: unknown }>()
  let meter: ForgeMeter = { remaining: null, resetAt: null, pollIntervalMillis: null }

  const note = (response: HttpClientResponse.HttpClientResponse) => {
    const remaining = wholeNumber(header(response, "x-ratelimit-remaining"))
    const reset = wholeNumber(header(response, "x-ratelimit-reset"))
    const poll = wholeNumber(header(response, "x-poll-interval"))
    meter = {
      remaining: remaining ?? meter.remaining,
      resetAt: reset === null ? meter.resetAt : reset * 1000,
      pollIntervalMillis: poll === null ? meter.pollIntervalMillis : poll * 1000
    }
  }

  /** One GET, with the token; the answer whatever its status, once its limits are noted. */
  const send = (path: string, etag: string | undefined) =>
    HttpClientRequest.get(`${api.base}${path}`).pipe(
      HttpClientRequest.setHeaders({
        ...api.headers,
        authorization: `${api.scheme} ${Redacted.value(api.token)}`,
        "user-agent": "Kunkodo-Workstream-Coordinator",
        ...(etag === undefined ? {} : { "if-none-match": etag })
      }),
      http.execute,
      Effect.mapError(() => failed("unreachable", `${api.name} could not be reached`)),
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(failed("unreachable", `${api.name} did not answer in time`))
      }),
      Effect.tap((response) => Effect.sync(() => note(response))),
      // Kunkodo's trace context is not the forge's business.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false)
    )

  /** Fails with what a status other than success or 304 means. */
  const refusal = Effect.fnUntraced(function* (
    response: HttpClientResponse.HttpClientResponse,
    what: string
  ) {
    const { status } = response
    if (status === 401) return yield* failed("refused", `${api.name} did not accept the token`)
    if (status === 403 || status === 429) {
      const limited =
        status === 429 ||
        header(response, "retry-after") !== undefined ||
        wholeNumber(header(response, "x-ratelimit-remaining")) === 0
      if (limited) {
        return yield* new ForgeRateLimited({
          until: waitUntil(response, yield* Clock.currentTimeMillis)
        })
      }
      return yield* failed("not_found", `${what} cannot be read with the token`)
    }
    if (status === 404 || status === 410) {
      return yield* failed("not_found", `${what} was not found, or the token cannot read it`)
    }
    if (status >= 500) {
      return yield* failed("unreachable", `${api.name} answered with an error (${status})`)
    }
    return yield* failed("unexpected", `${api.name} answered ${status} for ${what}`)
  })

  /**
   * The JSON at `path`, decoded with `schema`, and whether it changed since
   * it was last read here. `what` names it in a failure's message.
   */
  const getJson = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    what: string
  ) {
    const cached = cache.get(path)
    const response = yield* send(path, cached?.etag)
    let body: unknown
    let fresh = true
    if (response.status === 304 && cached !== undefined) {
      body = cached.body
      fresh = false
    } else if (response.status >= 200 && response.status < 300) {
      body = yield* response.json.pipe(
        Effect.mapError(() =>
          failed("unexpected", `${api.name} answered ${what} in a form Kunkodo does not read`)
        )
      )
      const etag = header(response, "etag")
      if (etag === undefined) cache.delete(path)
      else cache.set(path, { etag, body })
    } else {
      return yield* refusal(response, what)
    }
    const value = yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      // The issue would quote the answer.
      Effect.mapError(() =>
        failed("unexpected", `${api.name} answered ${what} in a form Kunkodo does not read`)
      )
    )
    return { value, fresh }
  })

  /**
   * Whether `path` is there: true for 204 or 200, false for 404 and 403 (the
   * token cannot tell), and a failure for anything else.
   */
  const exists = Effect.fnUntraced(function* (path: string, what: string) {
    const response = yield* send(path, undefined)
    if (response.status === 204 || response.status === 200) return true
    if (response.status === 404) return false
    if (
      response.status === 403 &&
      header(response, "retry-after") === undefined &&
      wholeNumber(header(response, "x-ratelimit-remaining")) !== 0
    ) {
      return false
    }
    return yield* refusal(response, what)
  })

  return { getJson, exists, meter: () => meter }
}

export type ForgeRequests = ReturnType<typeof makeForgeRequests>
