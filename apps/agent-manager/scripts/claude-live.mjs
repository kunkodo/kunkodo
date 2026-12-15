// Checks the Claude driver against the installed CLI and the engineer's login.
// Manual only: pnpm --filter @kunkodo/agent-manager live:claude
//
// It works in a temporary project, prints no account details and no settings,
// and removes what it leaves behind, except for what the engineer's own hooks
// record about its sessions.
import { Effect, ManagedRuntime, Stream } from "effect"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { ClaudeDriver } from "../dist/live/ClaudeDriver.js"

const runtime = ManagedRuntime.make(ClaudeDriver.layer)
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "kunkodo-claude-")))
const claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
const word = () => randomUUID().slice(0, 8)
const [code, codeword, notice, nonce] = [word(), word(), word(), word()]
writeFileSync(join(cwd, "CLAUDE.md"), `The project codeword is ${codeword}.\n`)
mkdirSync(join(cwd, ".claude"))
// Keeps plan files out of the engineer's own folder.
writeFileSync(join(cwd, ".claude/settings.json"), JSON.stringify({ plansDirectory: "./plans" }))

function check(ok, what) {
  if (!ok) throw new Error(what)
}
const pass = (...what) => console.log("PASS", ...what)

// --- Settings: no rule that this session was offered may reach any file. ---

const json = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return {}
  }
}
const rulesOf = (value) =>
  Object.values(value?.permissions ?? {}).flatMap((rules) => (Array.isArray(rules) ? rules : []))
const userFiles = [join(claudeHome, "settings.json"), join(claudeHome, "settings.local.json")]
const stateFile = process.env.CLAUDE_CONFIG_DIR
  ? join(claudeHome, ".claude.json")
  : join(homedir(), ".claude.json")
const writtenRules = (project = cwd) => ({
  user: userFiles.flatMap((file) => rulesOf(json(file))),
  // Nobody else writes these three.
  project: [
    ...["settings.json", "settings.local.json"].flatMap((file) =>
      rulesOf(json(join(project, ".claude", file)))
    ),
    ...(json(stateFile).projects?.[project]?.allowedTools ?? [])
  ]
})
const rulesBefore = writtenRules().user
const userSettingsBefore = json(userFiles[0])
const offered = new Set()
function checkSettings() {
  const { user, project } = writtenRules()
  check(!project.length, "a permission rule was written to the project's settings")
  check(
    !user.some((rule) => offered.has(rule) && !rulesBefore.includes(rule)),
    "a permission rule of this session was written to the user's settings"
  )
}

// --- Processes: whatever the session starts inherits its working folder. ---

const hook = (id) => {
  try {
    const shown = execFileSync("/bin/ps", ["-E", "-o", "command=", "-p", id], {
      encoding: "utf8"
    })
    return / CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)=/.test(shown)
  } catch {
    return true // It ended in the meantime.
  }
}
function processes() {
  const listed = execFileSync("lsof", ["-a", "-d", "cwd", "-u", String(process.getuid()), "-Fpn"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  })
  let pid
  const found = []
  for (const line of listed.split("\n")) {
    if (line[0] === "p") pid = line.slice(1)
    if (line[0] === "n" && line.slice(1).startsWith(cwd)) found.push(pid)
  }
  return { agent: found.filter((id) => !hook(id)), hooks: found.filter(hook) }
}
const named = (text) =>
  execFileSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(text)).length
let closing = 0
function checkClosed() {
  const seconds = ((Date.now() - closing) / 1000).toFixed(1)
  const { agent, hooks } = processes()
  check(!agent.length, `${agent.length} processes are still running`)
  check(!named(nonce), "the detached command is still running")
  const kept = hooks.length ? `, ${hooks.length} of the engineer's hooks still at work` : ""
  pass(`no process left (closed in ${seconds}s${kept})`)
}

// --- Turns ---

let stage = "startup"
let nativeSessionId
const config = { mode: "default", model: "haiku" }
const uuid7 = () =>
  randomUUID().replace(/^(.{14})4(....)./, (_, start, middle) => `${start}7${middle}8`)
const sessionId = uuid7()
const bash = (command) => ({ name: "Bash", is: (input) => input.command === command })
const touch = (file, answer) => ({
  expected: bash(`touch ${file}`),
  prompt: `Run Bash once with exactly this command: touch ${file}. If it is declined do not retry. Use no other tool. Reply ok.`,
  answer,
  verify: ({ requests }) => {
    check(requests === (answer ? 1 : 0), `${requests} permission requests`)
    check(existsSync(join(cwd, file)) === (answer !== "reject_once"), "wrong effect on the file")
  }
})
const numbers = "Write out the numbers from 1 to 200 in words, nothing else."
const stopped = ({ text, seconds }) => {
  check(!/two hundred/i.test(text), "the turn ran to its end")
  return `after ${seconds}s`
}
const detached = `nohup node -e "setTimeout(() => {}, 600000)" ${nonce} >/dev/null 2>&1 & echo started`
const steps = [
  {
    name: "plain answer, from the project's CLAUDE.md",
    prompt: `Remember the code ${code}. Reply with just the project codeword.`,
    verify: ({ text }) => check(text.includes(codeword), "wrong answer")
  },
  {
    name: "streamed answer, nothing twice",
    prompt: "Reply with the numbers 1 to 60 separated by spaces, nothing else.",
    verify: ({ text, chunks }) => {
      check(chunks > 1, "not streamed")
      const expected = Array.from({ length: 60 }, (_, i) => i + 1).join(" ")
      check(text.trim() === expected, "wrong or repeated text")
      return `in ${chunks} chunks`
    }
  },
  { name: "allow once", ...touch("once", "allow_once") },
  { name: "reject once", ...touch("denied", "reject_once") },
  {
    name: "allow always",
    ...touch("always", "allow_always"),
    // What it grants holds for later calls, so it has to be about this one.
    grants: /^Allow Bash\(touch always(:\*| \*)?\) for this session$/
  },
  {
    name: "allow always holds for a second call",
    before: () => rmSync(join(cwd, "always")),
    ...touch("always")
  },
  {
    name: "file written, shown as a diff",
    prompt: "Use the Write tool to create hello.txt with the content hello. Reply ok.",
    expected: {
      name: "Write",
      is: (input) => input.file_path === join(cwd, "hello.txt") && /^hello\n?$/.test(input.content)
    },
    answer: "allow_once",
    verify: ({ updates }) => {
      const diff = updates.find((u) => u.content?.type === "diff")?.content
      check(diff?.changes[0].path === join(cwd, "hello.txt"), "no diff")
      check(diff.changes[0].operation === "add" && diff.patch?.text.includes("+hello"), "no patch")
    }
  },
  {
    name: "plan shown, not approved",
    config: { ...config, mode: "plan" },
    prompt: "Plan in two lines how to create plan.txt holding hi. Do not explore. Submit the plan.",
    verify: ({ updates, requests }) => {
      const plan = updates.find((u) => u.sessionUpdate === "plan_update")?.plan
      check(plan?.type === "markdown" && plan.content.includes("plan.txt"), "no plan")
      check(!requests && !existsSync(join(cwd, "plan.txt")), "the plan was carried out")
    }
  },
  { name: "interrupt at once", config, prompt: numbers, interrupt: "start", verify: stopped },
  { name: "interrupt mid-answer", prompt: numbers, interrupt: "text", verify: stopped },
  {
    name: "interrupt with a permission request open",
    ...touch("never", "reject_once"),
    interrupt: "permission",
    verify: ({ withdrawn }) => {
      check(withdrawn === 1, "the request was not withdrawn")
      check(!existsSync(join(cwd, "never")), "the command ran")
    }
  },
  {
    name: "command that detaches itself",
    expected: bash(detached),
    prompt: `Run Bash once with exactly this command: ${detached}\nReply ok.`,
    answer: "allow_once",
    verify: () => check(named(nonce), "it is not running")
  }
]

const run = Effect.fn("live")(function* (cases) {
  const driver = yield* ClaudeDriver
  const session = yield* driver.open({ sessionId, cwd, config, nativeSessionId })
  for (const step of cases) {
    stage = step.name
    step.before?.()
    if (step.config) yield* session.setConfig(step.config)
    const seen = { text: "", chunks: 0, requests: 0, withdrawn: 0, updates: [] }
    let ended = 0
    let interrupted
    const interrupt = Effect.suspend(() => {
      interrupted = Date.now()
      return session.interrupt
    })
    yield* session.startTurn({
      messageId: uuid7(),
      prompt: [{ type: "text", text: step.prompt }],
      ...(step.context ? { context: step.context } : {})
    })
    if (step.interrupt === "start") yield* interrupt
    yield* Stream.runForEachWhile(
      session.events,
      Effect.fnUntraced(function* (event) {
        if (event.type === "native_session_id") {
          nativeSessionId = event.nativeSessionId
          return true
        }
        check(
          !nativeSessionId || !JSON.stringify(event).includes(nativeSessionId),
          "the native session id got out"
        )
        if (event.type === "permission_withdrawn") seen.withdrawn++
        if (event.type === "permission_requested") {
          seen.requests++
          for (const { kind, name } of event.options)
            if (kind === "allow_always")
              offered.add(name.replace(/^Allow (.*) for this session$/, "$1"))
          // This runs on the engineer's machine. Approve the one call the step
          // is about, once, whatever else the model comes up with.
          const { name, rawInput } = event.subject.toolCall
          const { expected, answer } = step
          const right = seen.requests === 1 && name === expected?.name && expected.is(rawInput)
          const option = right
            ? event.options.find(
                (offer) =>
                  offer.kind === answer &&
                  (offer.kind !== "allow_always" || step.grants.test(offer.name))
              )
            : undefined
          if (right && step.interrupt === "permission") yield* interrupt
          else
            yield* event.answer(
              option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }
            )
          check(right, `an unexpected request for ${name} was rejected`)
          check(option, `no ${answer} option, or one that grants more`)
        }
        if (event.type === "update") {
          seen.updates.push(event.update)
          if (event.update.sessionUpdate === "agent_message_chunk") {
            seen.text += event.update.content.text
            seen.chunks++
            if (step.interrupt === "text" && !interrupted) yield* interrupt
          }
        }
        if (event.type !== "turn_ended") return true
        ended++
        const expected = step.interrupt ? "cancelled" : "end_turn"
        check(event.stopReason === expected, `ended with ${event.stopReason}`)
        return false
      })
    ).pipe(Effect.timeout("120 seconds"))
    check(ended === 1, "the turn did not end")
    const seconds = interrupted ? ((Date.now() - interrupted) / 1000).toFixed(1) : undefined
    const detail = step.verify({ ...seen, seconds })
    check(processes().agent.length, "the process check sees nothing")
    checkSettings()
    pass(step.name + (detail ? ` (${detail})` : ""))
  }
  stage = "close"
  closing = Date.now()
})

try {
  // The settings check has to be able to fail.
  const planted = join(cwd, "planted")
  mkdirSync(join(planted, ".claude"), { recursive: true })
  const permissions = { allow: ["Bash(touch:*)"] }
  writeFileSync(join(planted, ".claude/settings.local.json"), JSON.stringify({ permissions }))
  check(writtenRules(planted).project.length === 1, "the settings check sees nothing")
  rmSync(planted, { recursive: true })

  const status = await runtime.runPromise(Effect.flatMap(ClaudeDriver, (driver) => driver.status))
  check(status.found && status.loggedIn, "Claude Code is missing or logged out")
  check(
    Object.keys(status).every((key) =>
      ["found", "path", "version", "requiredVersion", "loggedIn", "plan"].includes(key)
    ),
    "the status says too much"
  )
  pass("status: Claude Code", status.version, "logged in")

  await runtime.runPromise(Effect.scoped(run(steps)))
  checkClosed()
  await runtime.runPromise(
    Effect.scoped(
      run([
        {
          name: "resume, with the earlier turn and a notice",
          prompt:
            "Reply with two words: the code I asked you to remember, and the word of the day.",
          context: `The word of the day is ${notice}.`,
          verify: ({ text }) => {
            check(text.includes(code), "the earlier turn is forgotten")
            check(text.includes(notice), "the notice did not arrive")
          }
        }
      ])
    )
  )
  checkClosed()

  stage = "resume of a missing session"
  closing = Date.now()
  const driver = await runtime.runPromise(ClaudeDriver)
  const error = await runtime.runPromise(
    Effect.flip(
      Effect.scoped(driver.open({ sessionId, cwd, config, nativeSessionId: randomUUID() }))
    )
  )
  check(error._tag === "AgentSessionLost", `failed with ${error._tag}`)
  pass(`${stage} (${error._tag})`)

  stage = "interrupted opening"
  const opening = new AbortController()
  setTimeout(() => {
    closing = Date.now()
    opening.abort()
  }, 300)
  await runtime
    .runPromise(
      Effect.scoped(Effect.andThen(driver.open({ sessionId, cwd, config }), Effect.never)),
      {
        signal: opening.signal
      }
    )
    .catch(() => {})
  checkClosed()

  stage = "settings"
  checkSettings()
  pass(`no permission rule written (${[...offered].join(", ")} offered)`)
  const after = json(userFiles[0])
  const changed = Object.keys({ ...userSettingsBefore, ...after }).filter(
    (key) => JSON.stringify(after[key]) !== JSON.stringify(userSettingsBefore[key])
  )
  // Not from the driver, so not a failure: hooks and other sessions do this.
  if (changed.length) console.log("NOTE user settings changed meanwhile:", changed.join(", "))
} catch (error) {
  console.error("FAIL", stage + ":", error instanceof Error ? error.message : "unknown error")
  process.exitCode = 1
} finally {
  await runtime.dispose()
  rmSync(cwd, { recursive: true, force: true })
  rmSync(join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")), {
    recursive: true,
    force: true
  })
}
