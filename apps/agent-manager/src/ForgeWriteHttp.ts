import { ForgeLoopbackOrigins, type IntegrationKey } from "@kunkodo/protocol"
import { Clock, Config, Context, Effect, Layer, Schema, Semaphore } from "effect"

export class ForgeWriteRefused extends Schema.TaggedError<
  ForgeWriteRefused,
  { readonly brand: unique symbol }
>()("ForgeWriteRefused", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  waitUntil: Schema.optionalKey(Schema.Finite)
}) {}

export class ForgeWritePending extends Schema.TaggedError<
  ForgeWritePending,
  { readonly brand: unique symbol }
>()("ForgeWritePending", {}) {}

export class ForgeWriteFetch extends Context.Service<ForgeWriteFetch, typeof fetch>()(
  "kunkodo/agent-manager/ForgeWriteFetch"
) {
  static readonly layer = Layer.succeed(this, (...args) => fetch(...args))
}

const refused = (message: string, status?: number) =>
  new ForgeWriteRefused({ message, ...(status === undefined ? {} : { status }) })

const limitMessage = Schema.fromJsonString(Schema.Struct({ message: Schema.String }))
const requestTimeout = "15 seconds"
const maxReadBytes = 8 * 1024 * 1024
const maxAttempts = 3
const maxWait = 15 * 60_000

// Node fetch wraps the underlying DNS or connect error in TypeError.cause.
// Socket closures and response timeouts can happen after transmission.
const beforeConnection = (cause: unknown) =>
  cause instanceof Error &&
  Schema.is(
    Schema.Struct({
      code: Schema.Literals([
        "ECONNREFUSED",
        "ENOTFOUND",
        "EAI_AGAIN",
        "ENETUNREACH",
        "EHOSTUNREACH",
        "UND_ERR_CONNECT_TIMEOUT"
      ])
    })
  )(cause.cause)

async function readText(response: Response) {
  if (response.body === null) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const parts: string[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts.join("") + decoder.decode()
      length += value.byteLength
      if (length > maxReadBytes) throw new Error("Response exceeds the reading limit")
      parts.push(decoder.decode(value, { stream: true }))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const retryAt = (header: string | null, now: number) => {
  if (header === null) return undefined
  const time = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header)
  return Number.isSafeInteger(time) ? Math.max(now + 1000, time) : undefined
}

export interface ForgeWriteRequest {
  readonly base: string
  readonly authorization?: string
  readonly meter?: boolean
}

const make = Effect.gen(function* () {
  const fetchResponse = yield* ForgeWriteFetch
  const origins: Readonly<Record<string, string>> = yield* Config.schema(
    Schema.fromJsonString(ForgeLoopbackOrigins),
    "KUNKODO_FORGE_LOOPBACK_ORIGINS"
  ).pipe(Config.withDefault({}))
  const origin = (host: string, defaultHost = host) =>
    Object.hasOwn(origins, host) ? origins[host]! : `https://${defaultHost}`
  const meters = new Map<string, ReturnType<typeof makeMeter>>()
  // Creation happens in one synchronous turn, before any permit is awaited.
  const meterFor = (host: string) => {
    const prior = meters.get(host)
    if (prior !== undefined) return prior
    const meter = makeMeter()
    meters.set(host, meter)
    return meter
  }

  const connect = (
    key: IntegrationKey,
    { base, authorization, meter: metered = true }: ForgeWriteRequest
  ) => {
    const meter = meterFor(key.host)

    const request = Effect.fn("ForgeWriteHttp.request")(function* <E = never>(
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
      options: {
        readonly allowMissing?: boolean
        readonly beforeSend?: Effect.Effect<void, E>
        readonly afterRefusal?: Effect.Effect<void, E>
      } = {}
    ) {
      const writing = method !== "GET"
      const now = yield* Clock.currentTimeMillis
      const until = writing ? Math.max(meter.writeAt, meter.retryAt) : meter.retryAt
      if (metered && until > now) return yield* rateRefusal(key.host, until, now)
      if (options.beforeSend !== undefined) yield* options.beforeSend

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const lost = () =>
            writing
              ? new ForgeWritePending()
              : refused(`${key.host} did not answer Kunkodo's read.`)
          const fetchResult = Effect.tryPromise({
            try: async (signal) => {
              const response = await fetchResponse(base + path, {
                method,
                signal,
                redirect: "manual",
                headers: {
                  ...(key.provider === "github"
                    ? {
                        accept: "application/vnd.github+json",
                        "x-github-api-version": "2022-11-28"
                      }
                    : { accept: "application/json" }),
                  ...(authorization === undefined ? {} : { authorization }),
                  ...(body === undefined ? {} : { "content-type": "application/json" })
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) })
              })
              const { status, headers } = response
              if ((!writing && response.ok) || (status === 403 && key.provider === "github")) {
                // The body of a 403 only distinguishes a limit from permission trouble.
                const value =
                  status === 403
                    ? await readText(response).catch(() => "")
                    : await readText(response)
                return { status, headers, value }
              }
              // The server's success status is enough to confirm a mutation.
              void response.body?.cancel().catch(() => undefined)
              return { status, headers, value: "" }
            },
            catch: (cause) =>
              beforeConnection(cause)
                ? refused(`Kunkodo could not connect to ${key.host}.`)
                : lost()
          }).pipe(
            Effect.timeoutOrElse({ duration: requestTimeout, orElse: () => Effect.fail(lost()) })
          )

          const answer = yield* restore(fetchResult).pipe(
            Effect.ensuring(
              metered && writing && key.provider === "github"
                ? Clock.currentTimeMillis.pipe(
                    Effect.tap((at) =>
                      Effect.sync(() => {
                        meter.writeAt = at + 1000
                      })
                    )
                  )
                : Effect.void
            )
          )
          const { status, headers, value } = answer
          if (status >= 200 && status < 300) return answer
          if (options.allowMissing === true && status === 404) {
            if (options.afterRefusal !== undefined) yield* options.afterRefusal
            return answer
          }
          const remaining = headers.get("x-ratelimit-remaining")
          const retryAfter = headers.get("retry-after")
          const decoded = Schema.decodeOption(limitMessage)(value)
          const message = decoded._tag === "Some" ? decoded.value.message : ""
          const secondary =
            status === 403 &&
            key.provider === "github" &&
            (remaining === "0" ||
              retryAfter !== null ||
              /rate limit|abuse detection/i.test(message))
          if (status === 429 || secondary || (status === 503 && retryAfter !== null)) {
            const at = yield* Clock.currentTimeMillis
            const reset = headers.get("x-ratelimit-reset")
            const resetAt =
              reset === null ? NaN : /^\d+$/.test(reset) ? Number(reset) * 1000 : Date.parse(reset)
            const deadline =
              retryAt(retryAfter, at) ??
              ((remaining === "0" || status === 429) &&
              Number.isSafeInteger(resetAt) &&
              resetAt > at
                ? resetAt
                : at + 60_000)
            if (metered) meter.retryAt = deadline
            if (status !== 503 || !writing)
              return yield* rateRefusal(key.host, deadline, at, status)
          }
          if (status === 403)
            return yield* refused(
              `The write token does not have permission at ${key.host}.`,
              status
            )
          if (status === 401)
            return yield* refused(`${key.host} did not accept its write token.`, status)
          if (status === 404)
            return yield* refused(
              `The item could not be found at ${key.host}, or the write token cannot see it.`,
              status
            )
          if (status >= 300 && status < 400)
            return yield* refused(`${key.host} redirected the request.`, status)
          if (writing && (status >= 500 || status === 408)) return yield* new ForgeWritePending()
          return yield* refused(
            `${key.host} refused Kunkodo's ${writing ? "write" : "read"} (HTTP ${status}).`,
            status
          )
        }).pipe(
          Effect.catchTag("ForgeWriteRefused", (failure) =>
            options.afterRefusal === undefined
              ? Effect.fail(failure)
              : Effect.andThen(options.afterRefusal, Effect.fail(failure))
          )
        )
      )
    })

    const get = <S extends Schema.Top>(path: string, schema: S) =>
      request("GET", path).pipe(
        Effect.catchTag("ForgeWritePending", () =>
          Effect.fail(refused(`${key.host} did not answer Kunkodo's read.`))
        ),
        Effect.flatMap(({ value }) => Schema.decodeEffect(Schema.fromJsonString(schema))(value)),
        Effect.catchTag("SchemaError", () =>
          Effect.fail(refused(`Kunkodo could not read the answer from ${key.host}.`))
        )
      )
    return { get, request }
  }

  return {
    origin,
    connect,
    serialized: <A, E, R>(host: string, work: Effect.Effect<A, E, R>, wait = true) =>
      Effect.gen(function* () {
        let refusals = 0
        const locked = meterFor(host).lock.withPermits(1)(work)
        while (true) {
          const result = yield* Effect.result(locked)
          if (result._tag === "Success") return result.success
          const failure = result.failure
          if (!wait || !(failure instanceof ForgeWriteRefused) || failure.waitUntil === undefined)
            return yield* Effect.fail(failure)
          if (failure.status === 429 || failure.status === 403 || failure.status === 503) refusals++
          if (refusals >= maxAttempts) return yield* Effect.fail(failure)
          const now = yield* Clock.currentTimeMillis
          if (failure.waitUntil > now) yield* Effect.sleep(failure.waitUntil - now)
        }
      })
  }
})

const rateRefusal = (host: string, until: number, now: number, status?: number) =>
  new ForgeWriteRefused({
    message: `${host} is limiting requests until ${new Date(Math.min(until, 8.64e15)).toISOString()}.`,
    ...(status === undefined ? {} : { status }),
    ...(until - now <= maxWait ? { waitUntil: until } : {})
  })

const makeMeter = () => ({ lock: Semaphore.makeUnsafe(1), retryAt: 0, writeAt: 0 })

export class ForgeWriteHttp extends Context.Service<ForgeWriteHttp, Effect.Success<typeof make>>()(
  "kunkodo/agent-manager/ForgeWriteHttp"
) {
  static readonly layer = Layer.effect(this, make)
}
