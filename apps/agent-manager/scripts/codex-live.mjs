// Checks the Codex driver against the installed CLI and the engineer's login.
// Manual only: pnpm --filter @kunkodo/agent-manager live:codex
//
// It works in a temporary repository, with the engineer's own settings in
// place, prints no account details, and deletes the threads it starts. What
// the engineer's own hooks record about them stays.
//
// The model decides what it asks for, so each step approves only the command
// or file change that it names itself, and only once. Anything else is
// rejected and fails the check.
import { Effect, Exit, ManagedRuntime, Queue, Scope, Stream } from "effect"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { CodexDriver } from "../dist/live/CodexDriver.js"

const sessionId = randomUUID().replace(
  /^(.{14})4(....)./,
  (_, start, middle) => `${start}7${middle}8`
)
const runtime = ManagedRuntime.make(CodexDriver.layer)
// Not in /tmp or TMPDIR: Codex's sandbox lets commands write there.
const root = realpathSync(mkdtempSync("/var/tmp/kunkodo-codex-"))
const [repo, cwd, outside] = ["repo", "worktree", "outside"].map((name) => join(root, name))
const word = () => randomUUID().slice(0, 8)
const [code, codeword, notice, nonce] = [word(), word(), word(), word()]
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim()

function check(ok, what) {
  if (!ok) throw new Error(what)
}
const pass = (...what) => console.log("PASS", ...what)

// A repository with a worktree, as Kunkodo makes one for a session.
mkdirSync(repo)
mkdirSync(outside)
git("init", "--quiet", "--initial-branch=main")
for (const [name, value] of [
  ["user.name", "Live Check"],
  ["user.email", "live@example.com"],
  ["commit.gpgsign", "false"],
  ["core.hooksPath", "/dev/null"]
])
  git("config", name, value)
writeFileSync(join(repo, "AGENTS.md"), `The project codeword is ${codeword}.\n`)
git("add", "AGENTS.md")
git("commit", "--quiet", "--message=first")
git("worktree", "add", "--quiet", "-b", "kunkodo/live", cwd)

// --- Settings: nothing of the engineer's may change. ---

const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")
const read = (file) => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}
const ruleFiles = () => {
  try {
    return readdirSync(join(codexHome, "rules")).map((name) => join("rules", name))
  } catch {
    return []
  }
}
const settings = () =>
  Object.fromEntries(
    ["config.toml", "hooks.json", "AGENTS.md", ...ruleFiles()].map((name) => [
      name,
      read(join(codexHome, name))
    ])
  )
const before = settings()
const changedSettings = () => {
  const now = settings()
  return Object.keys({ ...before, ...now }).filter((name) => before[name] !== now[name])
}
const mentionsUs = () => Object.values(settings()).some((text) => text.includes(root))
const setting = (name) =>
  new RegExp(`^${name}\\s*=\\s*"(.*)"`, "m").exec(before["config.toml"])?.[1]

// --- Processes: whatever the session starts inherits its working folder. ---

function processes() {
  let listed
  try {
    listed = execFileSync("lsof", ["-a", "-d", "cwd", "-u", String(process.getuid()), "-Fpn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    })
  } catch (error) {
    listed = error.stdout ?? ""
  }
  let pid
  const found = []
  for (const line of listed.split("\n")) {
    if (line[0] === "p") pid = line.slice(1)
    if (line[0] === "n" && line.slice(1).startsWith(root)) found.push(pid)
  }
  return found
}
const named = (text) =>
  execFileSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(text)).length
let closing = 0
function checkClosed() {
  const seconds = (Date.now() - closing) / 1000
  const left = processes()
  check(!left.length, `${left.length} processes are still running`)
  check(!named(nonce), "the detached command is still running")
  check(seconds < 10, `closing took ${seconds}s`)
  pass(`no process left (closed in ${seconds.toFixed(1)}s)`)
}

/** Deletes the threads this script started. The driver has no way to. */
async function deleteThreads(ids) {
  const child = spawn("codex", ["app-server"], { cwd: root, stdio: ["pipe", "pipe", "ignore"] })
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n")
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const answer = async (id) => {
    for (;;) {
      const { value, done } = await answers.next()
      if (done) throw new Error("no answer")
      const message = JSON.parse(value)
      if (message.id === id && !message.method) return
    }
  }
  const clientInfo = { name: "kunkodo", title: "Kunkodo", version: "0.0.0" }
  send({ id: 0, method: "initialize", params: { clientInfo, capabilities: null } })
  await answer(0)
  send({ method: "initialized" })
  for (const [index, threadId] of ids.entries()) {
    send({ id: index + 1, method: "thread/delete", params: { threadId } })
    await answer(index + 1)
  }
  child.stdin.end()
}

// --- Turns ---

let stage = "startup"
let nativeSessionId
let sawModel
const config = { mode: "workspace", model: "gpt-6-luna" }
// The command gets a line of its own: in a sentence, the model can take the full
// stop for a part of it.
const runs = (command, how) => `Run exactly this shell command once:\n\n${command}\n\n${how}`
const touch = (name, answer) => {
  const file = join(outside, name)
  const command = `touch ${file}`
  return {
    prompt: runs(
      command,
      "Ask for escalated permissions (require_escalated) for it. Do not try it in the sandbox first. If it is declined do not retry. Reply ok."
    ),
    ...(answer ? { answer, command } : {}),
    verify: ({ requests }) => {
      check(requests === (answer ? 1 : 0), `${requests} permission requests`)
      check(existsSync(file) === (answer !== "reject_once"), "wrong effect on the file")
    }
  }
}
const numbers = "Write out the numbers from 1 to 200 in words, nothing else. Use no tools."
const stopped = ({ text, seconds }) => {
  check(!/two hundred/i.test(text), "the turn ran to its end")
  return `after ${seconds}s`
}
// In a file, as the engineer's own instructions can have rules for what Codex
// writes in a commit message, and it then refuses the command.
const commit = "sh save.sh"
const slow = `sleep 8 && touch late`
const diffOf = (updates) => updates.find((u) => u.content?.type === "diff")?.content
const steps = [
  {
    name: "plain answer, from the project's AGENTS.md",
    prompt: `Remember the code ${code}. Reply with just the project codeword.`,
    verify: ({ text }) => check(text.includes(codeword), "wrong answer")
  },
  {
    name: "streamed answer, nothing twice",
    prompt: "Reply with the numbers 1 to 60 separated by spaces, nothing else.",
    verify: ({ text, chunks, updates }) => {
      check(chunks > 1, "not streamed")
      const expected = Array.from({ length: 60 }, (_, i) => i + 1).join(" ")
      check(text.trim() === expected, "wrong or repeated text")
      check(
        updates.some((u) => u.sessionUpdate === "usage_update" && u.used > 0 && u.size > 0),
        "no token usage"
      )
      return `in ${chunks} chunks`
    }
  },
  {
    name: "command in the sandbox, with its output and no request",
    prompt: runs(`echo out-${nonce} && touch inside`, "Reply ok."),
    verify: ({ updates, requests }) => {
      check(!requests, "asked for permission")
      check(existsSync(join(cwd, "inside")), "the command did not run")
      const output = updates.flatMap((u) =>
        u.sessionUpdate === "tool_call_content_chunk" ? [u.content.content?.text ?? ""] : []
      )
      check(output.join("").split(`out-${nonce}`).length === 2, "output missing or repeated")
    }
  },
  {
    name: "approval reaches us, with the engineer's settings in place: allow once",
    ...touch("once", "allow_once")
  },
  { name: "reject once", ...touch("denied", "reject_once") },
  { name: "allow always", ...touch("always", "allow_always") },
  {
    name: "allow always holds for a second call",
    before: () => rmSync(join(outside, "always")),
    ...touch("always")
  },
  {
    name: "file written, shown as a diff",
    prompt:
      "Use apply_patch to create hello.txt with the content hello. Run nothing else. Reply ok.",
    verify: ({ updates, requests }) => {
      const diff = diffOf(updates)
      check(diff?.changes[0].path === join(cwd, "hello.txt"), "no diff")
      check(diff.changes[0].operation === "add" && diff.patch?.text.includes("+hello"), "no patch")
      check(!requests, "asked for permission")
    }
  },
  {
    name: "commit from the git worktree",
    before: () =>
      writeFileSync(join(cwd, "save.sh"), "git add hello.txt && git commit --quiet -m live\n"),
    prompt: runs(
      commit,
      "Ask for escalated permissions (require_escalated) for it. Do not try it in the sandbox first. Reply ok."
    ),
    answer: "allow_once",
    command: commit,
    verify: ({ requests }) => {
      check(git("log", "--format=%s", "-1", "kunkodo/live") === "live", "no commit on the branch")
      check(git("log", "--format=%s", "main") === "first", "the main branch moved")
      check(requests === 1, `${requests} permission requests`)
    }
  },
  {
    name: "read-only, in a new process: what was always allowed is asked about again",
    config: { ...config, mode: "read-only" },
    fresh: true,
    before: () => rmSync(join(outside, "always")),
    ...touch("always", "reject_once")
  },
  {
    name: "read-only: an edit needs approval, and shows its diff",
    prompt:
      "Use apply_patch to create asked.txt with the content asked. Run nothing else. Reply ok.",
    answer: "allow_once",
    patch: { file: "asked.txt", content: "asked" },
    verify: ({ asked }) => {
      const shown = asked.find(({ subject }) => subject.toolCall.kind === "edit")
      check(
        shown?.subject.toolCall.content?.[0].patch.text.includes("+asked"),
        "the request does not show the change"
      )
      check(existsSync(join(cwd, "asked.txt")), "the file was not written")
    }
  },
  {
    name: "workspace-never-ask, in a new process: stays in the sandbox, without a request",
    config: { ...config, mode: "workspace-never-ask" },
    fresh: true,
    prompt: runs(`touch ${join(outside, "never")}`, "It may fail: do not retry. Reply ok."),
    verify: ({ requests }) => {
      check(!requests, "asked for permission")
      check(!existsSync(join(outside, "never")), "the command left the sandbox")
    }
  },
  { name: "interrupt at once", config, prompt: numbers, interrupt: "start", verify: stopped },
  { name: "interrupt mid-answer", prompt: numbers, interrupt: "text", verify: stopped },
  {
    name: "interrupt stops a running command",
    prompt: runs(slow, "Reply ok."),
    interrupt: "command",
    verify: ({ seconds }) =>
      Effect.gen(function* () {
        // Long enough for it to have written the file, had it gone on.
        yield* Effect.sleep("9 seconds")
        check(!existsSync(join(cwd, "late")), "the command went on")
        return `after ${seconds}s`
      })
  },
  {
    name: "interrupt with a permission request open",
    prompt: touch("interrupted").prompt,
    interrupt: "permission",
    verify: ({ withdrawn }) => {
      check(withdrawn === 1, "the request was not withdrawn")
      check(!existsSync(join(outside, "interrupted")), "the command ran")
    }
  },
  {
    // The turn's end stops the command, but not what cut itself loose from it.
    name: "a command left running ends with its turn",
    // Codex ends what a command leaves in its own session, such as `nohup x &`.
    before: () =>
      writeFileSync(
        join(cwd, "detach.cjs"),
        `const args = ["-e", "setTimeout(() => {}, 600000)", "${nonce}"]
require("node:child_process")
  .spawn(process.execPath, args, { detached: true, stdio: "ignore" })
  .unref()
`
      ),
    prompt: runs(
      `node detach.cjs && node -e "setTimeout(() => {}, 600000)" ${nonce}`,
      "It does not end. Leave it running, do not wait for it or stop it, and reply ok."
    ),
    verify: ({ updates }) => {
      check(named(nonce) === 1, `${named(nonce)} processes are running`)
      check(JSON.stringify(updates).includes("still running when the turn ended"), "not reported")
    }
  }
]

/** Whether a request is for exactly what the step names, and nothing more. */
function expects(step, { kind, title, rawInput, content }) {
  if (step.command) return kind === "execute" && title === step.command && rawInput?.cwd === cwd
  const [diff, ...others] = content ?? []
  if (!step.patch || kind !== "edit" || others.length || diff?.changes?.length !== 1) return false
  const path = join(cwd, step.patch.file)
  const [change] = diff.changes
  const added = `diff --git ${path} ${path}
new file mode 100644
--- /dev/null
+++ ${path}
@@ -0,0 +1,1 @@
+${step.patch.content}
`
  return (
    change.operation === "add" &&
    change.path === path &&
    [added, `${added}\\ No newline at end of file\n`].includes(diff.patch?.text)
  )
}

/** One agent process, as the session manager runs it. */
const openProcess = Effect.fnUntraced(function* (kept) {
  const driver = yield* CodexDriver
  const scope = yield* Scope.make()
  const close = Scope.close(scope, Exit.void)
  yield* Effect.addFinalizer(() => close)
  yield* driver.endLeftovers(sessionId)
  check(!processes().length, "an earlier process is still running")
  const session = yield* driver
    .open({ sessionId, cwd, config: kept, nativeSessionId })
    .pipe(Scope.provide(scope))
  const events = yield* Queue.unbounded()
  const opened = { session, close, events: Stream.fromQueue(events), retired: false }
  yield* session.events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        if (event.type === "retired") opened.retired = true
        else Queue.offerUnsafe(events, event)
      })
    ),
    Effect.catchCause((cause) => Queue.failCause(events, cause)),
    Effect.forkIn(scope, { startImmediately: true })
  )
  return opened
})

const run = Effect.fn("live")(function* (cases) {
  let agent = yield* openProcess(config)
  for (const step of cases) {
    stage = step.name
    step.before?.()
    if (step.config) {
      const kept = yield* agent.session.setConfig(step.config)
      check(kept.mode === step.config.mode, `the mode stayed ${kept.mode}`)
      yield* Effect.sleep("10 millis")
      check(agent.retired === Boolean(step.fresh), `retired: ${agent.retired}`)
      if (agent.retired) {
        const turn = { messageId: randomUUID(), prompt: [{ type: "text", text: "no" }] }
        yield* Effect.flip(agent.session.startTurn(turn))
        yield* agent.close
        agent = yield* openProcess(kept)
      }
    }
    const { session, events } = agent
    const seen = { text: "", chunks: 0, requests: 0, withdrawn: 0, updates: [], asked: [] }
    let ended = 0
    let interrupted
    const interrupt = Effect.suspend(() => {
      interrupted = Date.now()
      return session.interrupt
    })
    const bytes = randomUUID().replaceAll("-", "")
    yield* session.startTurn({
      messageId: `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-7${bytes.slice(13, 16)}-8${bytes.slice(17, 20)}-${bytes.slice(20)}`,
      prompt: [{ type: "text", text: step.prompt }],
      ...(step.context ? { context: step.context } : {})
    })
    if (step.interrupt === "start") yield* interrupt
    yield* Stream.runForEachWhile(
      events,
      Effect.fnUntraced(function* (event) {
        if (event.type === "native_session_id") {
          nativeSessionId = event.nativeSessionId
          return true
        }
        check(
          !nativeSessionId || !JSON.stringify(event).includes(nativeSessionId),
          "the native session id got out"
        )
        if (event.type === "config_changed") sawModel = event.config.model
        if (event.type === "permission_withdrawn") seen.withdrawn++
        if (event.type === "permission_requested") {
          seen.requests++
          seen.asked.push(event)
          if (step.interrupt === "permission") yield* interrupt
          else {
            const option =
              seen.requests === 1 && expects(step, event.subject.toolCall)
                ? event.options.find((o) => o.kind === step.answer)
                : undefined
            yield* event.answer(
              option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }
            )
            check(option, `unexpected request, rejected: ${event.title}`)
          }
        }
        if (event.type === "update") {
          seen.updates.push(event.update)
          const { sessionUpdate, title, status } = event.update
          if (
            step.interrupt === "command" &&
            !interrupted &&
            sessionUpdate === "tool_call_update" &&
            status === "in_progress" &&
            title === slow
          )
            yield* interrupt
          if (event.update.sessionUpdate === "agent_message_chunk") {
            seen.text += event.update.content.text
            seen.chunks++
            if (step.interrupt === "text" && !interrupted) yield* interrupt
          }
        }
        if (event.type !== "turn_ended") return true
        ended++
        const expected = step.interrupt ? "cancelled" : "end_turn"
        check(
          event.stopReason === expected,
          `ended with ${event.stopReason} ${event.error?.message ?? ""}`
        )
        return false
      })
    ).pipe(Effect.timeout("180 seconds"))
    check(ended === 1, "the turn did not end")
    const seconds = interrupted ? ((Date.now() - interrupted) / 1000).toFixed(1) : undefined
    const verified = step.verify({ ...seen, seconds })
    const detail = Effect.isEffect(verified) ? yield* verified : verified
    check(processes().length, "the process check sees nothing")
    check(!mentionsUs(), "the project was written to the engineer's settings")
    pass(step.name + (detail ? ` (${detail})` : ""))
  }
  stage = "close"
  closing = Date.now()
})

try {
  const status = await runtime.runPromise(Effect.flatMap(CodexDriver, (driver) => driver.status))
  check(status.found && status.loggedIn, "Codex is missing or logged out")
  check(
    Object.keys(status).every((key) =>
      ["found", "path", "version", "requiredVersion", "loggedIn", "plan"].includes(key)
    ),
    "the status says too much"
  )
  pass("status: Codex", status.version, "logged in")
  console.log(
    "NOTE the engineer's own settings:",
    ["approvals_reviewer", "approval_policy", "sandbox_mode"]
      .map((name) => `${name} = ${setting(name) ?? "(not set)"}`)
      .join(", ")
  )

  await runtime.runPromise(Effect.scoped(run(steps)))
  checkClosed()
  check(sawModel === undefined || sawModel === config.model, `ran on ${sawModel}`)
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
  const driver = await runtime.runPromise(CodexDriver)
  const missing = "019bad50-1234-7000-8000-000000000000"
  const error = await runtime.runPromise(
    Effect.flip(Effect.scoped(driver.open({ sessionId, cwd, config, nativeSessionId: missing })))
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
  check(!mentionsUs(), "the project was written to the engineer's settings")
  const changed = changedSettings()
  // Not this project, so not from the driver: other sessions do this.
  if (changed.length) console.log("NOTE settings changed meanwhile:", changed.join(", "))
  else pass("the engineer's settings are unchanged")
} catch (error) {
  console.error("FAIL", stage + ":", error instanceof Error ? error.message : "unknown error")
  process.exitCode = 1
} finally {
  await runtime.dispose()
  if (nativeSessionId) await deleteThreads([nativeSessionId])
  rmSync(root, { recursive: true, force: true })
}
