import { Schema } from "effect"
import { Readable } from "node:stream"

/**
 * A mode the CLI named in a control message: in its answer to a change
 * (`confirmed`), or in what it gave to a hook. Put into its output by `sayModes`.
 */
export interface ModeSaid {
  readonly type: "kunkodo_mode"
  readonly mode: string
  readonly confirmed: boolean
  readonly session_id?: string | undefined
}

const answer = Schema.is(
  Schema.Struct({
    type: Schema.Literal("control_response"),
    response: Schema.Struct({ response: Schema.Struct({ mode: Schema.String }) })
  })
)
const hook = Schema.is(
  Schema.Struct({
    type: Schema.Literal("control_request"),
    request: Schema.Struct({
      // Not "can_use_tool", whose input the model writes.
      subtype: Schema.Literal("hook_callback"),
      input: Schema.Struct({
        permission_mode: Schema.String,
        session_id: Schema.optionalKey(Schema.String)
      })
    })
  })
)

function modeIn(line: Buffer): ModeSaid | undefined {
  // Most lines are ordinary messages, and some are large.
  if (!line.includes('"control_re')) return undefined
  let message: unknown
  try {
    message = JSON.parse(line.toString())
  } catch {
    return undefined
  }
  if (answer(message))
    return { type: "kunkodo_mode", mode: message.response.response.mode, confirmed: true }
  if (!hook(message)) return undefined
  const { permission_mode: mode, session_id } = message.request.input
  return { type: "kunkodo_mode", mode, session_id, confirmed: false }
}

async function* withModes(output: AsyncIterable<Buffer>) {
  let parts: Buffer[] = []
  for await (const chunk of output) {
    let from = 0
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
      const line = Buffer.concat([...parts, chunk.subarray(from, at + 1)])
      const said = modeIn(line)
      yield said ? Buffer.concat([Buffer.from(JSON.stringify(said) + "\n"), line]) : line
      parts = []
      from = at + 1
    }
    if (from < chunk.length) parts.push(chunk.subarray(from))
  }
  yield Buffer.concat(parts)
}

/**
 * The CLI's output, with an ordinary message in front of each control message
 * that names a permission mode.
 *
 * The SDK answers control messages at once, and queues ordinary ones. So when
 * it says that a change was confirmed, nothing tells which of the queued
 * reports of a mode came before that, and which after. With the same news in
 * the queue, the last one in it is the last one the CLI sent.
 */
export function sayModes(output: AsyncIterable<Buffer>) {
  const marked = Readable.from(withModes(output), { objectMode: false })
  // Reads as its end. The process is watched on its own.
  marked.on("error", () => {})
  return marked
}
