import { AgentError } from "@kunkodo/protocol"
import { Deferred, Effect, Schema, Stream } from "effect"

/** The two ends of a running app-server's stdio. */
export interface CodexWire {
  /** What it prints, in pieces of any size. Ends with the process. */
  readonly output: AsyncIterable<Uint8Array>
  /** Resolves once the process has taken the text, rejects if it is gone. */
  readonly write: (text: string) => Promise<void>
}

export type RpcId = string | number

/**
 * Codex answered a request with an error. The message can hold the thread's
 * id. Internal to the driver.
 */
export class CodexRefused extends Schema.TaggedError<
  CodexRefused,
  { readonly brand: unique symbol }
>()("CodexRefused", { code: Schema.Finite, message: Schema.String }) {}

export const codexError = (message: string) => new AgentError({ agent: "codex", message })
export const exited = () => codexError("Codex exited unexpectedly.")

// JSON-RPC 2.0 without its `jsonrpc` field, one message to a line.
const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
    method: Schema.optionalKey(Schema.String),
    params: Schema.optionalKey(Schema.Json),
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ code: Schema.Finite, message: Schema.String }))
    )
  })
)

export interface CodexHandlers {
  readonly notification: (method: string, params: Schema.Json) => Effect.Effect<void>
  /** Has to see to it that every request gets one `respond` or `refuse`. */
  readonly request: (id: RpcId, method: string, params: Schema.Json) => Effect.Effect<void>
}

/** The client side of `codex app-server`. Nothing is read until `run` runs. */
export function makeCodexRpc(wire: CodexWire, handlers: CodexHandlers) {
  const waiting = new Map<RpcId, Deferred.Deferred<Schema.Json, AgentError | CodexRefused>>()
  let gone = false
  let lastId = 0

  // Waits until the process has taken the message, so a caller cannot pile up
  // messages that it does not read. Giving up on the wait leaves no half line.
  const send = (message: object) =>
    Effect.suspend(() =>
      gone
        ? Effect.fail(exited())
        : Effect.tryPromise({
            try: () => wire.write(JSON.stringify(message) + "\n"),
            catch: exited
          })
    )

  const request = <A>(
    method: string,
    params: object,
    result: Schema.ConstraintDecoder<A>,
    seconds = 15
  ): Effect.Effect<A, AgentError | CodexRefused> =>
    Effect.suspend(() => {
      const id = ++lastId
      const reply = Deferred.makeUnsafe<Schema.Json, AgentError | CodexRefused>()
      waiting.set(id, reply)
      return send({ id, method, params }).pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.timeoutOrElse({
          duration: `${seconds} seconds`,
          orElse: () => Effect.fail(codexError("Codex did not answer in time."))
        }),
        Effect.flatMap((value) =>
          Schema.decodeEffect(result)(value).pipe(
            Effect.mapError(() => codexError("Codex gave an answer that Kunkodo cannot read."))
          )
        ),
        Effect.ensuring(Effect.sync(() => waiting.delete(id)))
      )
    })

  // An answer that does not arrive is lost with the process, which `run` reports.
  const respond = (id: RpcId, result: Schema.Json) => Effect.ignore(send({ id, result }))
  const refuse = (id: RpcId) =>
    Effect.ignore(
      send({ id, error: { code: -32601, message: "Kunkodo does not support this request." } })
    )

  const receive = Effect.fnUntraced(function* (line: string) {
    if (!line.trim()) return
    const message = yield* Schema.decodeEffect(Message)(line).pipe(
      Effect.orElseSucceed(() => undefined)
    )
    if (!message) return yield* Effect.logDebug("Malformed Codex message")
    const { id, method, params = null, result = null, error } = message
    if (method !== undefined) {
      yield* id === undefined || id === null
        ? handlers.notification(method, params)
        : handlers.request(id, method, params)
      return
    }
    const reply = id === undefined || id === null ? undefined : waiting.get(id)
    if (!reply) return yield* Effect.logDebug("Codex answer to no request")
    yield* error ? Deferred.fail(reply, new CodexRefused(error)) : Deferred.succeed(reply, result)
  })

  // The owner of the process ends it. Closing its output early would break it
  // off while it still cleans up, so do not let the stream do that.
  const output: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      const source = wire.output[Symbol.asyncIterator]()
      return { next: () => source.next() }
    }
  }
  /** Reads until the process is gone, and then always fails. */
  const run: Effect.Effect<never, AgentError> = Stream.fromAsyncIterable(output, exited).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(receive),
    Effect.andThen(Effect.fail(exited())),
    Effect.ensuring(
      Effect.suspend(() => {
        gone = true
        return Effect.forEach([...waiting.values()], (reply) => Deferred.fail(reply, exited()), {
          discard: true
        })
      })
    )
  )

  return { request, notify: (method: string) => send({ method }), respond, refuse, run }
}
export type CodexRpc = ReturnType<typeof makeCodexRpc>
