import { ForgeLoopbackOrigins, type IntegrationKey } from "@kunkodo/protocol"
import { Clock, Config, Context, Effect, Layer, Schema, Semaphore } from "effect"

export class ForgeWriteRefused extends Schema.TaggedError<
  ForgeWriteRefused,
  { readonly brand: unique symbol }
>()("ForgeWriteRefused", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int)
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

  const connect = (key: IntegrationKey, { base, authorization }: ForgeWriteRequest) => {
    const meter = meterFor(key.host)

    const request = Effect.fn("ForgeWriteHttp.request")(function* <E = never>(
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
      options: {
        readonly allowMissing?: boolean
        readonly beforeSend?: Effect.Effect<void, E>
      } = {}
    ) {
      const writing = method !== "GET"
      for (let attempt = 1; ; attempt++) {
        const now = yield* Clock.currentTimeMillis
        const until = writing ? Math.max(meter.writeAt, meter.retryAt) : meter.retryAt
        if (until > now) yield* Effect.sleep(until - now)
        if (options.beforeSend !== undefined) yield* options.beforeSend
        if (writing && key.provider === "github")
          meter.writeAt = (yield* Clock.currentTimeMillis) + 1000

        const lost = () =>
          writing ? new ForgeWritePending() : refused(`${key.host} did not answer Kunkodo's read.`)
        const answer = yield* Effect.tryPromise({
          try: async (signal) => {
            const response = await fetchResponse(base + path, {
              method,
              signal,
              redirect: "manual",
              headers: {
                ...(key.provider === "github"
                  ? { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }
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
                status === 403 ? await readText(response).catch(() => "") : await readText(response)
              return { status, headers, value }
            }
            // The server's success status is enough to confirm a mutation.
            void response.body?.cancel().catch(() => undefined)
            return { status, headers, value: "" }
          },
          catch: lost
        }).pipe(
          Effect.timeoutOrElse({ duration: requestTimeout, orElse: () => Effect.fail(lost()) })
        )

        const { status, headers, value } = answer
        if ((status >= 200 && status < 300) || (options.allowMissing === true && status === 404))
          return answer
        const remaining = headers.get("x-ratelimit-remaining")
        const retryAfter = headers.get("retry-after")
        const decoded = Schema.decodeOption(limitMessage)(value)
        const message = decoded._tag === "Some" ? decoded.value.message : ""
        const secondary =
          status === 403 &&
          key.provider === "github" &&
          (remaining === "0" || retryAfter !== null || /rate limit|abuse detection/i.test(message))
        if (status === 503 && retryAfter !== null) {
          const at = yield* Clock.currentTimeMillis
          meter.retryAt = retryAt(retryAfter, at) ?? at + 60_000
          if (!writing && attempt < maxAttempts) continue
        }
        if (status === 429 || secondary) {
          const at = yield* Clock.currentTimeMillis
          const reset = headers.get("x-ratelimit-reset")
          const resetAt =
            reset === null ? NaN : /^\d+$/.test(reset) ? Number(reset) * 1000 : Date.parse(reset)
          meter.retryAt =
            retryAt(retryAfter, at) ??
            ((remaining === "0" || status === 429) && Number.isSafeInteger(resetAt) && resetAt > at
              ? resetAt
              : at + 60_000)
          if (attempt < maxAttempts) continue
          return yield* refused(`${key.host} is still limiting requests. Try again later.`, status)
        }
        if (status === 403)
          return yield* refused(`The write token does not have permission at ${key.host}.`, status)
        if (status === 401)
          return yield* refused(`${key.host} did not accept its write token.`, status)
        if (status === 404)
          return yield* refused(`The item could not be found at ${key.host}.`, status)
        if (status >= 300 && status < 400)
          return yield* refused(`${key.host} redirected the request.`, status)
        if (writing && (status >= 500 || status === 408)) return yield* new ForgeWritePending()
        return yield* refused(
          `${key.host} refused Kunkodo's ${writing ? "write" : "read"} (HTTP ${status}).`,
          status
        )
      }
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
    serialized: <A, E, R>(host: string, work: Effect.Effect<A, E, R>) =>
      meterFor(host).lock.withPermits(1)(work)
  }
})

const makeMeter = () => ({ lock: Semaphore.makeUnsafe(1), retryAt: 0, writeAt: 0 })

export class ForgeWriteHttp extends Context.Service<ForgeWriteHttp, Effect.Success<typeof make>>()(
  "kunkodo/agent-manager/ForgeWriteHttp"
) {
  static readonly layer = Layer.effect(this, make)
}
