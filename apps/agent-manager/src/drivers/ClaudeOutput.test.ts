import { query, type Options, type Query } from "@anthropic-ai/claude-agent-sdk"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { EventEmitter } from "node:events"
import { PassThrough, Readable } from "node:stream"
import { sayModes } from "./ClaudeOutput.ts"

const bytes = async (stream: AsyncIterable<Buffer>) => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString()
}
const lines = (...messages: object[]) => messages.map((m) => JSON.stringify(m) + "\n").join("")
const answer = (response: object) => ({
  type: "control_response",
  response: { subtype: "success", request_id: "r", response }
})
const hook = (input: object) => ({
  type: "control_request",
  request_id: "h",
  request: { subtype: "hook_callback", callback_id: "c", input }
})

it.effect("says each mode right before the control message that names it", () =>
  Effect.gen(function* () {
    const text = { type: "assistant", text: 'é\u2028 "control_response"' }
    const input = { permission_mode: "plan", session_id: "s" }
    // The input of a tool call is the model's.
    const tool = { ...hook(input), request: { subtype: "can_use_tool", input } }
    const sent = lines(
      tool,
      text,
      answer({ mode: "auto" }),
      answer({}),
      hook(input),
      hook({}),
      text
    )
    const expected = lines(
      tool,
      text,
      { type: "kunkodo_mode", mode: "auto", confirmed: true },
      answer({ mode: "auto" }),
      answer({}),
      { type: "kunkodo_mode", mode: "plan", session_id: "s", confirmed: false },
      hook(input),
      hook({}),
      text
    )
    const whole = Buffer.from(sent + "{broken")
    // Whatever pieces it arrives in.
    for (const size of [1, 7, 64, whole.length]) {
      const pieces = Array.from({ length: Math.ceil(whole.length / size) }, (_, i) =>
        whole.subarray(i * size, (i + 1) * size)
      )
      const read = yield* Effect.promise(() => bytes(sayModes(Readable.from(pieces))))
      assert.strictEqual(read, expected + "{broken")
    }
  })
)

const status = (permissionMode: string) => ({ type: "system", subtype: "status", permissionMode })

// The real SDK on a CLI that exists only here. What the driver relies on: the
// SDK hands on a message it does not know, in order, and one that came before
// an answer is there once it has given that answer.
it.effect("reaches the SDK's messages in the place of the answer", () =>
  Effect.gen(function* () {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const cli = new EventEmitter()
    const respond = (request: { request_id: string; request: { subtype: string } }) => {
      const isMode = request.request.subtype === "set_permission_mode"
      const reply = {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: request.request_id,
          response: isMode ? { mode: "plan" } : { commands: [], models: [], account: {} }
        }
      }
      // In one piece, so that the SDK reads all of it in one go.
      stdout.write(isMode ? lines(status("default"), reply, status("acceptEdits")) : lines(reply))
    }
    let pending = ""
    stdin.on("data", (chunk) => {
      const parts = (pending + String(chunk)).split("\n")
      pending = parts.pop() ?? ""
      for (const part of parts) if (part) respond(JSON.parse(part))
    })
    const spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"] = () => ({
      stdin,
      stdout: sayModes(stdout),
      killed: false,
      exitCode: null,
      kill: () => {
        cli.emit("exit", 0, null)
        return true
      },
      on: cli.on.bind(cli),
      once: cli.once.bind(cli),
      off: cli.off.bind(cli)
    })
    const prompt: Parameters<typeof query>[0]["prompt"] = {
      // No prompt, and no end of them.
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) })
    }
    const session: Query = query({
      prompt,
      options: { spawnClaudeCodeProcess, pathToClaudeCodeExecutable: "/no/such/claude", env: {} }
    })
    yield* Effect.promise(() => session.initializationResult())
    const answered = yield* Effect.promise(() => session.setPermissionMode("plan"))
    assert.deepStrictEqual(answered, { mode: "plan" })
    const messages: AsyncIterator<unknown> = session[Symbol.asyncIterator]()
    const seen: unknown[] = []
    for (let i = 0; i < 3; i++) seen.push((yield* Effect.promise(() => messages.next())).value)
    assert.deepStrictEqual(seen, [
      status("default"),
      { type: "kunkodo_mode", mode: "plan", confirmed: true },
      status("acceptEdits")
    ])
    session.close()
  })
)
