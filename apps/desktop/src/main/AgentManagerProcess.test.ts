import { NodeFileSystem } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer } from "effect"
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { temporaryFolder } from "../test/TempFolder.ts"
import {
  AgentManagerProcess,
  closeInheritedIn,
  environmentFor,
  launcherFor
} from "./AgentManagerProcess.ts"
import { DesktopConfig } from "./DesktopConfig.ts"

interface Spawned {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly options: SpawnOptions
  readonly child: EventEmitter & { unrefed: boolean }
}

const starting = (dataRoot: string, path?: Effect.Effect<string>) => {
  const spawned: Array<Spawned> = []
  const layer = AgentManagerProcess.layerWith(
    (command, args, options) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        unrefed: false,
        unref() {
          child.unrefed = true
        }
      })
      spawned.push({ command, args, options, child })
      return child as unknown as ChildProcess
    },
    {
      execPath: "/Applications/Kunkodo.app/Contents/MacOS/Kunkodo",
      environment: { PATH: "/usr/bin", ELECTRON_RENDERER_URL: "http://localhost:5173", HOME: "/h" },
      platform: "darwin",
      bash: "/bin/bash",
      path
    }
  ).pipe(
    Layer.provide(
      DesktopConfig.layer({
        packaged: true,
        program: "/app/agent-manager/main.js",
        bundledVersion: "1"
      })
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { KUNKODO_DATA_DIR: dataRoot, KUNKODO_AGENT_MANAGER_PORT: "17420" }
        })
      )
    ),
    Layer.provide(NodeFileSystem.layer)
  )
  return { spawned, layer }
}

describe("AgentManagerProcess", () => {
  it.effect("starts the Agent Manager detached, with Electron's Node, its data and its port", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      const { spawned, layer } = starting(folder)
      const started = yield* Effect.flatMap(AgentManagerProcess, (process) => process.start).pipe(
        Effect.provide(layer)
      )
      assert.strictEqual(spawned.length, 1)
      const [{ command, args, options, child }] = spawned as [Spawned]
      assert.strictEqual(command, "/Applications/Kunkodo.app/Contents/MacOS/Kunkodo")
      assert.deepStrictEqual(args, ["/app/agent-manager/main.js"])
      assert.isTrue(options.detached)
      assert.isTrue(child.unrefed)
      assert.strictEqual(options.cwd, join(folder, "agent-manager"))
      assert.deepStrictEqual(options.env, {
        PATH: "/usr/bin",
        HOME: "/h",
        ELECTRON_RUN_AS_NODE: "1",
        KUNKODO_DATA_DIR: folder,
        KUNKODO_AGENT_MANAGER_PORT: "17420",
        KUNKODO_COORDINATOR_PORT: "7430"
      })
      assert.strictEqual(options.stdio?.[0], "ignore")
      assert.strictEqual(typeof options.stdio?.[1], "number")

      // Its log and its folder are the engineer's alone.
      const log = join(folder, "agent-manager", "agent-manager.log")
      assert.isTrue(existsSync(log))
      assert.strictEqual(statSync(log).mode & 0o777, 0o600)
      assert.strictEqual(statSync(join(folder, "agent-manager")).mode & 0o777, 0o700)

      assert.strictEqual(started.pid, 4242)
      assert.isFalse(started.exited())
      child.emit("exit", 1, null)
      assert.isTrue(started.exited())
    })
  )

  it.effect("gives it the PATH found for it, found once for every start", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      let asked = 0
      const { spawned, layer } = starting(
        folder,
        Effect.sync(() => {
          asked++
          return "/opt/homebrew/bin:/usr/bin"
        })
      )
      yield* Effect.gen(function* () {
        const process = yield* AgentManagerProcess
        // Nothing is asked until it is started.
        assert.strictEqual(asked, 0)
        yield* process.start
        yield* process.start
      }).pipe(Effect.provide(layer))
      assert.strictEqual(asked, 1)
      assert.deepStrictEqual(
        spawned.map(({ options }) => options.env?.["PATH"]),
        ["/opt/homebrew/bin:/usr/bin", "/opt/homebrew/bin:/usr/bin"]
      )
    })
  )

  it.effect("starts nothing in a data directory that is a link", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      mkdirSync(join(folder, "elsewhere"))
      symlinkSync(join(folder, "elsewhere"), join(folder, "agent-manager"))
      const { spawned, layer } = starting(folder)
      const error = yield* Effect.flatMap(AgentManagerProcess, (process) => process.start).pipe(
        Effect.provide(layer),
        Effect.flip
      )
      assert.strictEqual(error._tag, "DataDirectoryNotOurs")
      assert.strictEqual(spawned.length, 0)
    })
  )

  it.effect("starts nothing when its log is a link", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      mkdirSync(join(folder, "agent-manager"), { mode: 0o700 })
      writeFileSync(join(folder, "elsewhere.log"), "")
      symlinkSync(join(folder, "elsewhere.log"), join(folder, "agent-manager", "agent-manager.log"))
      const { spawned, layer } = starting(folder)
      const error = yield* Effect.flatMap(AgentManagerProcess, (process) => process.start).pipe(
        Effect.provide(layer),
        Effect.flip
      )
      assert.strictEqual(error._tag, "PrivateFileNotOurs")
      assert.strictEqual(spawned.length, 0)
    })
  )

  it("passes on the environment without Electron's own settings", () => {
    assert.deepStrictEqual(
      environmentFor(
        { PATH: "/bin", ELECTRON_ENABLE_LOGGING: "1", KUNKODO_DATA_DIR: "/old", GONE: undefined },
        { dataRoot: "/data", service: "agent-manager", port: 7420, coordinatorPort: 7431 }
      ),
      {
        PATH: "/bin",
        ELECTRON_RUN_AS_NODE: "1",
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_AGENT_MANAGER_PORT: "7420",
        KUNKODO_COORDINATOR_PORT: "7431"
      }
    )
    assert.strictEqual(
      environmentFor(
        { PATH: "/usr/bin" },
        { dataRoot: "/data", service: "agent-manager", port: 7420, coordinatorPort: 7431 },
        "/opt/homebrew/bin"
      ).PATH,
      "/opt/homebrew/bin"
    )
  })

  it("gives the Coordinator its own settings alone, and both services the loopback origins", () => {
    const inherited = {
      PATH: "/bin",
      KUNKODO_COORDINATOR_ALLOWED_ORIGINS: "http://localhost:5173",
      KUNKODO_COORDINATOR_DATABASE_URL: "postgres://kunkodo:s3cret@db.example/kunkodo",
      KUNKODO_ENGINEER_NAME: "Ada",
      KUNKODO_FORGE_POLL_INTERVAL: "10 seconds",
      KUNKODO_FORGE_LOOPBACK_ORIGINS: '{"github.com":"http://127.0.0.1:8888"}'
    }
    assert.deepStrictEqual(
      environmentFor(inherited, {
        dataRoot: "/data",
        service: "agent-manager",
        port: 7420,
        coordinatorPort: 7431
      }),
      {
        PATH: "/bin",
        ELECTRON_RUN_AS_NODE: "1",
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_AGENT_MANAGER_PORT: "7420",
        KUNKODO_COORDINATOR_PORT: "7431",
        KUNKODO_FORGE_LOOPBACK_ORIGINS: inherited.KUNKODO_FORGE_LOOPBACK_ORIGINS
      }
    )
    assert.deepStrictEqual(
      environmentFor(inherited, {
        dataRoot: "/data",
        service: "workstream-coordinator",
        port: 7431,
        coordinatorPort: 7431
      }),
      {
        ...inherited,
        ELECTRON_RUN_AS_NODE: "1",
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_COORDINATOR_PORT: "7431"
      }
    )
  })

  it("gives the Coordinator its own port and drops the inherited Agent Manager port", () => {
    assert.deepStrictEqual(
      environmentFor(
        {
          KUNKODO_AGENT_MANAGER_PORT: "7420",
          KUNKODO_COORDINATOR_PORT: "7430",
          KUNKODO_COORDINATOR_URL: "https://team.example"
        },
        { dataRoot: "/data", service: "workstream-coordinator", port: 7431, coordinatorPort: 7431 }
      ),
      {
        ELECTRON_RUN_AS_NODE: "1",
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_COORDINATOR_PORT: "7431"
      }
    )
  })

  it("runs it through bash on Linux, to close what Electron left open", () => {
    const linux = launcherFor("linux", "/bin/bash", "/opt/Kunkodo/kunkodo", "/opt/am/main.js")
    assert.strictEqual(linux.command, "/bin/bash")
    assert.deepStrictEqual(linux.args.slice(2), [
      "kunkodo-agent-manager",
      "/opt/Kunkodo/kunkodo",
      "/opt/am/main.js"
    ])
    assert.include(linux.args[1], 'exec "$@"')
    for (const [platform, bash] of [
      ["darwin", "/bin/bash"],
      ["win32", undefined],
      ["linux", undefined]
    ] as const)
      assert.deepStrictEqual(launcherFor(platform, bash, "electron", "main.js"), {
        command: "electron",
        args: ["main.js"]
      })
  })

  it.effect.skipIf(!existsSync("/bin/bash"))(
    "closes what it inherited past stdio, and keeps stderr going where it was sent",
    () =>
      Effect.gen(function* () {
        const folder = yield* temporaryFolder
        // Writes to stderr, then stays, holding what it was given, until its
        // stdin ends: so a descriptor that closes before that was not passed on.
        const program = join(folder, "child.cjs")
        writeFileSync(
          program,
          'process.stderr.write("to stderr\\n"); process.stdin.on("end", () => process.exit(0)).resume()'
        )
        const fds = existsSync("/proc/self/fd") ? "/proc/$$/fd" : "/dev/fd"
        const result = yield* Effect.promise(
          () =>
            new Promise<{ stderr: string; extraClosedWhileRunning: boolean }>((resolve) => {
              const child = spawn(
                "/bin/bash",
                ["-c", closeInheritedIn(fds), "launcher", process.execPath, program],
                // A fourth descriptor, as Electron leaves open without close-on-exec.
                { stdio: ["pipe", "ignore", "pipe", "pipe"] }
              )
              let stderr = ""
              let exited = false
              let extraClosedWhileRunning = false
              child.stderr?.on("data", (chunk) => (stderr += String(chunk)))
              const extra = child.stdio[3] as NodeJS.ReadableStream
              extra.on("data", () => undefined)
              // Only then is the child told to go. Had it kept the descriptor,
              // neither would end, and the test would time out.
              extra.on("end", () => {
                extraClosedWhileRunning = !exited
                child.stdin?.end()
              })
              child.on("exit", () => {
                exited = true
              })
              child.on("close", () => resolve({ stderr, extraClosedWhileRunning }))
            })
        )
        assert.strictEqual(result.stderr, "to stderr\n")
        assert.isTrue(result.extraClosedWhileRunning)
      })
  )
})
