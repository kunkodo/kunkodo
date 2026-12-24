import { Effect } from "effect"
import { execFile } from "node:child_process"
import { cp, mkdir, readFile } from "node:fs/promises"
import { basename, join, matchesGlob, posix, relative } from "node:path"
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

/** What of a command only a container has: the image's own user, group and tools. */
const needsContainer = /^(corepack enable$|install --directory )/

/**
 * What the app's Dockerfile makes, built in `directory` without Docker: each
 * stage's files in a folder of its own, copied and built as its instructions
 * say, and then what the last stage says of how to run it. It installs from
 * pnpm's store, which `pnpm install` filled, and asks no registry. An
 * instruction that it does not know fails the build.
 *
 * Not here: the base image, the user, the volume and Docker's own reading of
 * the file. CI builds the image itself.
 */
export const buildImage = Effect.fn("buildImage")(function* (directory: string) {
  return yield* Effect.tryPromise(async (signal) => {
    const ignored = (await readFile(join(repository, ".dockerignore"), "utf8"))
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
    const inContext = (path: string) =>
      !ignored.some((pattern) => matchesGlob(relative(repository, path), pattern))

    const roots = new Map<string, string>()
    const image = {
      root: "",
      workdir: "/",
      environment: {} as Record<string, string>,
      command: [] as ReadonlyArray<string>,
      healthcheck: [] as ReadonlyArray<string>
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
              await cp(
                join(context, source),
                join(workdir, target, target.endsWith("/") ? basename(source) : ""),
                { recursive: true, ...(from === undefined ? { filter: inContext } : {}) }
              )
            }
            break
          }
          case "RUN": {
            const command = rest.replaceAll(/--mount=\S+ /g, "")
            if (needsContainer.test(command)) break
            await run("sh", ["-c", command], {
              cwd: workdir,
              signal,
              env: { ...process.env, pnpm_config_offline: "true" }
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
            image.command = JSON.parse(rest) as ReadonlyArray<string>
            break
          case "HEALTHCHECK":
            image.healthcheck = JSON.parse(
              rest.slice(rest.indexOf("CMD ") + 4)
            ) as ReadonlyArray<string>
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
})

/** Runs a command of the image's, as `docker exec` does, and fails when it does. */
export const runInImage = (
  [file = "", ...args]: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>
) =>
  Effect.tryPromise((signal) =>
    run(file, args, { signal, env: { PATH: process.env["PATH"], ...environment } })
  )
