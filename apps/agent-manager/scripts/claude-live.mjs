// Manual only. Run pnpm --filter @kunkodo/agent-manager live:claude.
import { SecureRandom } from "effect/crypto"
import { Effect, Layer, ManagedRuntime, Stream } from "effect"
import { execFileSync } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { mkdtempSync, readFileSync, existsSync, rmSync, unlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { ClaudeDriver } from "../dist/server/ClaudeDriver.js"

const runtime = ManagedRuntime.make(Layer.merge(ClaudeDriver.layer, SecureRandom.layerWebCrypto))
const cwd = mkdtempSync(join(tmpdir(), "kunkodo-claude-"))
const word = randomUUID().slice(0, 8)
const hash = (value) => createHash("sha256").update(value).digest("hex")
const settings = () =>
  [
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
    join(cwd, ".claude/settings.json"),
    join(cwd, ".claude/settings.local.json")
  ].map((file, index) => {
    if (!existsSync(file)) return { bytes: "absent", settings: "absent" }
    const content = readFileSync(file)
    const bytes = hash(content)
    // Another CLI can install and remove a user statusLine while this runs.
    // Distinguish that exact change from a settings or permissions write.
    if (index === 0) {
      try {
        const user = JSON.parse(content.toString())
        delete user.statusLine
        return { bytes, settings: hash(JSON.stringify(user)) }
      } catch {
        /* Compare raw bytes for JSONC and other settings formats. */
      }
    }
    return { bytes, settings: bytes }
  })
const before = settings()
let grant
let statusLineChanged = false
function checkSettings() {
  for (const [i, after] of settings().entries()) {
    check(after.settings === before[i].settings)
    if (after.bytes !== before[i].bytes) statusLineChanged = true
    if (grant && after.bytes !== grant[i].bytes) check(after.settings === grant[i].settings)
  }
}
const known = new Set([process.pid])
function children() {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,comm="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((row) => row[3] !== "/bin/ps" && row[3] !== "ps")
  let count
  do {
    count = known.size
    for (const [pid, parent, group] of rows)
      if (known.has(+parent) || (+group !== process.pid && known.has(+group))) known.add(+pid)
  } while (known.size !== count)
  return rows.filter(([pid]) => +pid !== process.pid && known.has(+pid)).length
}

let stage = "startup"
let nativeSessionId
const bash = (file, option) => ({
  name: option ?? "same-session repeat",
  option,
  file,
  prompt:
    "Run Bash once with exactly this command: touch " +
    file +
    ". If declined do not retry. No other tools. Reply ok."
})
const steps = [
  { name: "plain answer", prompt: "Remember code " + word + ". Reply with just ok." },
  {
    name: "streamed answer",
    prompt: "Reply with numbers 1 to 30 separated by spaces, nothing else."
  },
  bash("smoke-once", "allow_once"),
  bash("smoke-denied", "reject_once"),
  bash("smoke-session", "allow_always"),
  bash("smoke-session"),
  { name: "interrupt mid-turn", prompt: "Write out the numbers 1 to 200 in words." }
]
function check(ok) {
  if (!ok) throw new Error("Check failed")
}

const run = Effect.fn("live")(function* (cases) {
  const ids = yield* SecureRandom.SecureRandom
  const driver = yield* ClaudeDriver
  const session = yield* driver.open({ cwd, config: driver.defaultConfig, nativeSessionId })
  for (const step of cases) {
    stage = step.name
    let text = "",
      chunks = 0,
      permissions = 0,
      ended = false,
      interrupted = false
    yield* session.startTurn({
      messageId: yield* ids.uuidV7(),
      prompt: [{ type: "text", text: step.prompt }]
    })
    yield* Stream.runForEachWhile(
      session.events,
      Effect.fnUntraced(function* (event) {
        if (event.type === "native_session_id") nativeSessionId = event.nativeSessionId
        if (event.type === "permission_requested") {
          const { name, rawInput } = event.subject.toolCall
          const option = event.options.find((o) => o.kind === step.option)
          const expected =
            name === "Bash" &&
            step.file &&
            rawInput?.command === "touch " + step.file &&
            ++permissions === 1 &&
            option
          if (step.option === "allow_always") grant = settings()
          yield* event.answer(
            expected ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }
          )
          check(expected)
        }
        if (event.type === "update" && event.update.sessionUpdate === "agent_message_chunk") {
          text += event.update.content.text
          chunks++
          if (stage === "interrupt mid-turn" && !interrupted) {
            interrupted = true
            yield* session.interrupt
          }
        }
        if (event.type !== "turn_ended") return true
        check(event.stopReason === (interrupted ? "cancelled" : "end_turn"))
        ended = true
        return false
      })
    ).pipe(Effect.timeout("90 seconds"))
    check(ended && nativeSessionId && permissions === (step.option ? 1 : 0))
    if (stage === "plain answer") check(/^ok[.!]?$/i.test(text.trim()))
    if (stage === "streamed answer")
      check(chunks > 1 && text.trim() === Array.from({ length: 30 }, (_, i) => i + 1).join(" "))
    if (stage === "interrupt mid-turn") check(interrupted)
    if (stage === "resume memory") check(text.trim().includes(word))
    if (step.file) {
      const path = join(cwd, step.file)
      check(existsSync(path) === (step.option !== "reject_once"))
      if (step.option === "allow_always") unlinkSync(path)
    }
    check(children() > 0)
    checkSettings()
    if (stage === "same-session repeat") {
      check(grant)
      const identical = settings().every((snapshot, i) => snapshot.bytes === grant[i].bytes)
      console.log(
        identical
          ? "PASS approval settings byte-identical"
          : "NOTE user statusLine changed during approval"
      )
    }
    console.log("PASS", stage, "chunks", chunks, "requests", permissions)
  }
})

try {
  await runtime.runPromise(Effect.scoped(run(steps)))
  stage = "settings"
  checkSettings()
  stage = "session close"
  check(children() === 0)
  stage = "resume"
  await runtime.runPromise(
    Effect.scoped(
      run([
        {
          name: "resume memory",
          prompt: "What code did I ask you to remember? Reply with just the code."
        }
      ])
    )
  )
  stage = "missing resume id"
  await runtime.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* ClaudeDriver
        const failure = yield* Effect.flip(
          driver.open({ cwd, config: driver.defaultConfig, nativeSessionId: randomUUID() })
        )
        check(failure._tag === "AgentError" && failure.message.includes("resume"))
      })
    )
  )
  console.log("PASS", stage)
  checkSettings()
  console.log(
    statusLineChanged ? "PASS settings unchanged except user statusLine" : "PASS settings unchanged"
  )
  stage = "no leftover child processes"
  check(children() === 0)
  console.log("PASS", stage)
} catch {
  console.error("FAIL", stage)
  process.exitCode = 1
} finally {
  await runtime.dispose()
  rmSync(cwd, { recursive: true, force: true })
}
