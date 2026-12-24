import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { cp, mkdir, readdir, readFile, stat } from "node:fs/promises"
import { basename, join, posix, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const app = fileURLToPath(new URL("../../", import.meta.url))
const repository = join(app, "../..")
const run = promisify(execFile)

interface Instruction {
  readonly name: string
  readonly rest: string
}

const stagesOf = (dockerfile: string): ReadonlyArray<ReadonlyArray<Instruction>> =>
  dockerfile
    .replaceAll(/^#.*\n/gm, "")
    .replaceAll(/\\\n/g, " ")
    .split(/^(?=FROM )/m)
    .filter((stage) => stage.startsWith("FROM "))
    .map((stage) =>
      stage
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const [name = ""] = line.split(" ", 1)
          return { name, rest: line.slice(name.length).trim() }
        })
    )

/**
 * A pattern of `.dockerignore` as Docker reads it. Node's own globs leave out
 * the files whose names begin with a dot, which Docker's `*` takes.
 */
const matcher = (pattern: string) =>
  new RegExp(
    `^${pattern
      .replaceAll(/[.+?()[\]{}|^$\\]/g, "\\$&")
      .replaceAll(/\*\*\/|\*/g, (glob) => (glob === "*" ? "[^/]*" : "(?:.*/)?"))}$`
  )

/**
 * Whether `.dockerignore` lets a file of the repository into the build, by its
 * path from the root. As Docker has it, the last pattern that matches the file
 * or a folder it is in decides.
 */
export const readContext = Effect.tryPromise(async () => {
  const patterns = (await readFile(join(repository, ".dockerignore"), "utf8"))
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => ({
      admits: line.startsWith("!"),
      pattern: matcher(line.replace(/^!/, ""))
    }))
  return (path: string) => {
    const parts = path.split("/")
    const paths = parts.map((_, index) => parts.slice(0, index + 1).join("/"))
    const last = patterns.findLast(({ pattern }) =>
      paths.some((candidate) => pattern.test(candidate))
    )
    return last?.admits ?? true
  }
})

/** The files that a `COPY` names, or that are in a folder it names. */
const filesAt = async (path: string) => {
  if ((await stat(path)).isFile()) return [path]
  const found = await readdir(path, { recursive: true, withFileTypes: true })
  return found.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
}

const decodeCommand = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.String))
)

/** What of a command only a container has: the image's own user, group and tools. */
const needsContainer = /^(corepack enable$|install --directory )/

/**
 * What the app's Dockerfile makes, built in `directory` without Docker: each
 * stage's files in a folder of its own, copied and built as its instructions
 * say, and then what the last stage says of how to run it. It installs from the
 * store that `pnpm install` filled for this checkout, and asks no registry. An
 * instruction that it does not know fails the build.
 *
 * Not here: the base image, the user, the volume and Docker's own reading of
 * the file. CI builds the image itself.
 */
export const buildImage = Effect.fn("buildImage")(function* (directory: string) {
  const inContext = yield* readContext
  const built = yield* Effect.tryPromise(async (signal) => {
    // Elsewhere, on another disk, pnpm would choose another.
    const { stdout: store } = await run("pnpm", ["store", "path"], { cwd: repository, signal })
    const roots = new Map<string, string>()
    const image = {
      root: "",
      workdir: "/",
      environment: {} as Record<string, string>,
      command: "",
      healthcheck: ""
    }
    const stages = stagesOf(await readFile(join(app, "Dockerfile"), "utf8"))
    for (const [index, stage] of stages.entries()) {
      image.root = join(directory, String(index))
      image.workdir = "/"
      for (const { name, rest } of stage) {
        const workdir = join(image.root, image.workdir)
        switch (name) {
          case "FROM":
            roots.set(/ AS (\S+)$/.exec(rest)?.[1] ?? "", image.root)
            break
          case "WORKDIR":
            image.workdir = posix.resolve(image.workdir, rest)
            await mkdir(join(image.root, image.workdir), { recursive: true })
            break
          case "COPY": {
            const [, from] = /^--from=(\S+) /.exec(rest) ?? []
            const context = from === undefined ? repository : roots.get(from)
            if (context === undefined) throw new Error(`No stage is called ${from}`)
            const sources = rest.replace(/^--from=\S+ /, "").split(" ")
            const target = sources.pop() ?? ""
            for (const source of sources) {
              const origin = join(context, source)
              const copy = join(workdir, target, target.endsWith("/") ? basename(source) : "")
              for (const file of await filesAt(origin)) {
                if (from === undefined && !inContext(relative(repository, file))) continue
                await cp(file, join(copy, relative(origin, file)))
              }
            }
            break
          }
          case "RUN": {
            const command = rest.replaceAll(/--mount=\S+ /g, "")
            if (needsContainer.test(command)) break
            await run("sh", ["-c", command], {
              cwd: workdir,
              signal,
              env: {
                ...process.env,
                pnpm_config_offline: "true",
                pnpm_config_store_dir: store.trim()
              }
            })
            break
          }
          case "ENV":
            for (const setting of rest.split(" ")) {
              const [variable = "", value = ""] = setting.split("=", 2)
              image.environment[variable] = value
            }
            break
          case "CMD":
            image.command = rest
            break
          case "HEALTHCHECK":
            image.healthcheck = rest.slice(rest.indexOf("CMD ") + 4)
            break
          case "USER":
          case "VOLUME":
          case "EXPOSE":
            break
          default:
            throw new Error(`The tests do not know the Dockerfile's ${name}`)
        }
      }
    }
    return image
  })
  return {
    ...built,
    command: yield* decodeCommand(built.command),
    healthcheck: yield* decodeCommand(built.healthcheck)
  }
})

/** Runs a command of the image's, as `docker exec` does, and fails when it does. */
export const runInImage = (
  [file = "", ...args]: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>
) =>
  Effect.tryPromise((signal) =>
    run(file, args, { signal, env: { PATH: process.env["PATH"], ...environment } })
  )
