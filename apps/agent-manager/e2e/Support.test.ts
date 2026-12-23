// What keeps the tests off the rest of the machine: the live ones run on an
// engineer's, with their repositories, processes and Codex threads.
import { assert, it } from "@effect/vitest"
import { ToolCallId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeRepository, temporaryFolder, until } from "./support/BuiltServer.ts"
import { installFakeCodex } from "./support/FakeCodexHome.ts"
import { endingSession } from "./support/LiveCleanUp.ts"
import { isCodeQuestion, newSessionId } from "./support/LiveAgent.ts"
import { claudeRecords } from "./support/LiveClaude.ts"
import { codexRecords, isShellCall, ownThreads } from "./support/LiveCodex.ts"
import { isExpectedNote, isExpectedWorkflow, workflowDifferences } from "./support/LiveMcp.ts"
import { processesIn } from "./support/Processes.ts"

/** Sets variables of this process for as long as the scope is open. */
const withEnvironment = (variables: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = Object.keys(variables).map((name) => [name, process.env[name]] as const)
      Object.assign(process.env, variables)
      return before
    }),
    (before) =>
      Effect.sync(() => {
        for (const [name, value] of before)
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
      })
  )

it.live("a fixture is made in its own folder, whatever repository git was told of", () =>
  Effect.gen(function* () {
    const folder = yield* temporaryFolder(tmpdir())
    const other = makeRepository(join(folder, "other"))
    other.git("config", "core.hooksPath", "untouched")
    const state = () => [
      readFileSync(join(other.path, ".git/config"), "utf8"),
      other.git("for-each-ref"),
      readdirSync(join(other.path, ".git")).toSorted()
    ]
    const before = state()
    yield* withEnvironment({
      GIT_DIR: join(other.path, ".git"),
      GIT_WORK_TREE: other.path,
      GIT_INDEX_FILE: join(other.path, ".git/index"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "planted"
    })
    const made = makeRepository(join(folder, "made"))
    assert.strictEqual(made.git("rev-parse", "--show-toplevel"), made.path)
    assert.strictEqual(made.git("log", "--format=%s"), "Start")
    assert.strictEqual(made.git("config", "core.hooksPath"), "/dev/null")
    assert.deepStrictEqual(state(), before)
  })
)

const runs = (child: ChildProcess) => child.exitCode === null && child.signalCode === null

it.live("the clean-up ends what is a session's own, and nothing else that works there", () =>
  Effect.gen(function* () {
    const folder = yield* temporaryFolder(tmpdir())
    const start = (environment: NodeJS.ProcessEnv, ...args: ReadonlyArray<string>) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)", ...args], {
            cwd: folder,
            env: environment,
            stdio: "ignore"
          })
        ),
        (child) => Effect.sync(() => void child.kill("SIGKILL"))
      )
    const session = newSessionId()
    const mark = { KUNKODO_SESSION: session }
    const own = yield* start(mark)
    const others = [
      // A helper of the engineer's, another session, and a hook of this one.
      yield* start({}),
      yield* start({ KUNKODO_SESSION: randomUUID() }),
      yield* start({ ...mark, CLAUDE_PLUGIN_ROOT: "/plugin" }),
      // One that only speaks of the session, as a search for it would.
      yield* start({}, `KUNKODO_SESSION=${session}`, "after")
    ]
    yield* until(() => processesIn(folder).length === 5)

    yield* Effect.scoped(Effect.map(endingSession("claude"), ({ cover }) => cover(session)))
    yield* until(() => !runs(own))
    assert.deepStrictEqual(others.map(runs), [true, true, true, true])
  })
)

it("only a thread of the test's folder and time is the test's own", () => {
  const since = 1_800_000_000_500
  const thread = { id: "own", cwd: "/work", createdAt: 1_800_000_000 }
  const others = [
    { ...thread, id: "elsewhere", cwd: "/home/project" },
    { ...thread, id: "below", cwd: "/work/inside" },
    { ...thread, id: "older", createdAt: 1_799_999_999 },
    { id: "no folder", createdAt: thread.createdAt },
    { id: "no time", cwd: "/work" },
    null
  ]
  assert.deepStrictEqual(ownThreads([...others, thread], "/work", since), ["own"])
})

it.live("the clean-up deletes the test's threads, and no other that Codex lists", () =>
  Effect.gen(function* () {
    const folder = yield* temporaryFolder(tmpdir())
    const codex = installFakeCodex(folder)
    yield* withEnvironment(codex.environment)
    const sessions = join(codex.environment.CODEX_HOME ?? "", "sessions")
    mkdirSync(sessions)
    const plant = (id: string, cwd: string) =>
      writeFileSync(
        join(sessions, `${id}.jsonl`),
        JSON.stringify({ payload: { id, cwd, timestamp: new Date().toISOString() } }) + "\n"
      )
    const { cover, forget } = yield* codexRecords
    cover(folder)
    plant("own", folder)
    plant("engineer", "/home/engineer/project")
    yield* forget
    assert.deepStrictEqual(readdirSync(sessions), ["engineer.jsonl"])

    // What Codex says when it refuses stays out of the failure.
    cover(folder)
    plant("own", folder)
    writeFileSync(join(sessions, "..", "own.writer"), "")
    const refused = String(yield* forget.pipe(Effect.sandbox, Effect.flip))
    assert.include(refused, "CodexRefused")
    assert.notInclude(refused, "active writer")
    rmSync(join(sessions, "..", "own.writer"))

    // One that is too old is not even started.
    plant("own", folder)
    const script = readFileSync(codex.path, "utf8")
    writeFileSync(codex.path, script.replace(/FAKE_CODEX_VERSION=\S+/, "FAKE_CODEX_VERSION=0.1.0"))
    cover(folder)
    assert.include(String(yield* forget.pipe(Effect.sandbox, Effect.flip)), "found no Codex thread")
    assert.deepStrictEqual(readdirSync(sessions).toSorted(), ["engineer.jsonl", "own.jsonl"])
  })
)

it.live("removes Claude Code's records of folders inside the test's own, and no others", () =>
  Effect.gen(function* () {
    const home = yield* temporaryFolder(tmpdir())
    yield* withEnvironment({ CLAUDE_CONFIG_DIR: home })
    const projects = join(home, "projects")
    const add = (name: string) => mkdirSync(join(projects, name), { recursive: true })
    const others = ["-var-tmp-kunkodo-e2e-Abc", "-var-tmp-kunkodo-e2e-Abcd-project", "-var-tmp"]
    for (const name of others) add(name)
    yield* Effect.gen(function* () {
      const { coverIn } = yield* claudeRecords
      coverIn("/var/tmp/kunkodo-e2e-Abc")
      add("-var-tmp-kunkodo-e2e-Abc-data-agent-manager-worktrees-1")
      add("-var-tmp-kunkodo-e2e-Abc-data-agent-manager-worktrees-2")
    }).pipe(Effect.scoped)
    assert.deepStrictEqual(readdirSync(projects).toSorted(), others.toSorted())

    // Some are there before the test: they are not its own, and stay.
    const refused = yield* Effect.gen(function* () {
      const { coverIn } = yield* claudeRecords
      return yield* Effect.exit(Effect.sync(() => coverIn("/var/tmp/kunkodo-e2e-Abcd")))
    }).pipe(Effect.scoped)
    assert.strictEqual(refused._tag, "Failure")
    assert.deepStrictEqual(readdirSync(projects).toSorted(), others.toSorted())
  })
)

it("only the expected question can receive the live test code", () => {
  const q = {
    question: "Which test code?",
    header: "Code",
    allowOther: true,
    multiSelect: false,
    options: [
      { label: "Red", description: "" },
      { label: "Blue", description: "" }
    ]
  }
  assert.isTrue(isCodeQuestion([q]))
  assert.isFalse(isCodeQuestion([q, q]))
  assert.isFalse(isCodeQuestion([{ ...q, question: "Something else?" }]))
  assert.isFalse(isCodeQuestion([{ ...q, options: [] }]))
  assert.isFalse(isCodeQuestion([{ ...q, allowOther: false }]))
})

const allowed = (command: string, change: object = {}) =>
  isShellCall(
    {
      toolCallId: ToolCallId.make("call"),
      name: "shell",
      kind: "execute",
      title: "touch proof",
      rawInput: { command, cwd: "/work" },
      ...change
    },
    "touch proof",
    "/work"
  )

it("only the very command is allowed, whatever it is called", () => {
  assert.isTrue(allowed("/bin/zsh -lc 'touch proof'"))
  for (const command of [
    "touch proof",
    "/tmp/sh -lc 'touch proof'",
    "/bin/zsh -lc 'touch proof; rm -r .'",
    "/bin/zsh -lc 'touch proof' && rm -r .",
    "/bin/zsh -lc 'touch proof' 'more'"
  ])
    assert.isFalse(allowed(command), command)
  const right = "/bin/zsh -lc 'touch proof'"
  assert.isFalse(allowed(right, { rawInput: { command: right, cwd: "/" } }))
  assert.isFalse(allowed(right, { rawInput: { command: right } }))
  assert.isFalse(allowed(right, { name: "apply_patch" }))
  assert.isFalse(allowed(right, { kind: "edit" }))
})

const workstream = "01a28c92-e3d4-75c9-ad5b-5d05d75f3805"
const note = (
  change: object = {},
  rawInput: unknown = { workstreamId: workstream, text: "code" }
) =>
  isExpectedNote(
    {
      subject: {
        type: "tool_call",
        toolCall: {
          toolCallId: ToolCallId.make("call"),
          name: "mcp__kunkodo__write_note",
          kind: "other",
          title: "kunkodo: write_note",
          rawInput,
          ...change
        }
      }
    } as never,
    workstream,
    "code"
  )

it("only the very note asked for may be written in a live test", () => {
  assert.isTrue(note())
  assert.isTrue(note({}, { workstreamId: workstream, text: "code", idempotencyKey: "k" }))
  for (const rawInput of [
    { workstreamId: workstream, text: "code " },
    { workstreamId: workstream, text: "other" },
    { workstreamId: "01a28c92-e3d4-75c9-ad5b-5d05d75f3806", text: "code" },
    { workstreamId: workstream, text: "code", choice: "more" },
    { workstreamId: workstream },
    { text: "code" },
    null,
    "code"
  ])
    assert.isFalse(note({}, rawInput), JSON.stringify(rawInput))
  for (const name of ["mcp__kunkodo__write_decision", "mcp__other__write_note", "write_note"])
    assert.isFalse(note({ name }), name)
  assert.isFalse(
    isExpectedNote({ subject: { type: "plan", plan: "" } } as never, workstream, "code")
  )
})

const differences = (rawInput: unknown, name = "mcp__kunkodo__write_workflow") =>
  workflowDifferences(
    {
      subject: { type: "tool_call", toolCall: { name, rawInput } }
    } as never,
    { name: "Live", definition: { steps: [{ id: "a" }, { id: "b" }] } }
  )

it("a refused workflow's failure names only the format's own fields", () => {
  assert.deepStrictEqual(
    differences({
      name: "Live",
      definition: { steps: [{ id: "a" }, { id: "secret", model: "secret" }], secret: 1 }
    }),
    [
      "call.definition.steps.1.id",
      "call.definition.steps.1.model",
      "call.definition.(another field)"
    ]
  )
  assert.deepStrictEqual(differences("secret"), ["call"])
  assert.deepStrictEqual(differences({}, "mcp__kunkodo__write_note"), [
    "the tool, mcp__kunkodo__write_note"
  ])
  assert.deepStrictEqual(differences({}, "mcp__secret__tool"), ["the tool, one with another name"])
})

it("only the very workflow asked for may be saved in a live test", () => {
  const definition = { trigger: { type: "manual" }, steps: [{ id: "a" }] }
  const basedOn = { workflowId: workstream, version: 1 }
  const saves = (rawInput: unknown, expected: object = {}, name = "write_workflow") =>
    isExpectedWorkflow(
      {
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: ToolCallId.make("call"),
            name: `mcp__kunkodo__${name}`,
            rawInput
          }
        }
      } as never,
      { name: "Live", definition, ...expected }
    )
  assert.isTrue(saves({ name: "Live", definition }))
  // The tool takes the name inside the definition as well.
  assert.isTrue(saves({ name: "Live", definition: { name: "Live", ...definition } }))
  assert.isTrue(saves({ definition, basedOn, name: "Live" }, { basedOn }))
  for (const rawInput of [
    { name: "Other", definition },
    { name: "Live", definition: { name: "Other", ...definition } },
    { name: "Live", definition: { ...definition, steps: [] } },
    { name: "Live", definition: { ...definition, more: true } },
    { name: "Live", definition, basedOn },
    { name: "Live", definition, more: true },
    { name: "Live" },
    null
  ])
    assert.isFalse(saves(rawInput), JSON.stringify(rawInput))
  assert.isFalse(saves({ name: "Live", definition }, { basedOn }))
  assert.isFalse(saves({ name: "Live", definition }, {}, "write_note"))
})

it.live("a shell that the engineer's settings name by a relative path is not known", () =>
  Effect.gen(function* () {
    yield* withEnvironment({ SHELL: "/opt/shell/fish" })
    assert.isTrue(allowed("/opt/shell/fish -lc 'touch proof'"))
    yield* withEnvironment({ SHELL: "./local-shell" })
    assert.isFalse(allowed("./local-shell -lc 'touch proof'"))
  })
)
