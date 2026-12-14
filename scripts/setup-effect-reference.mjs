#!/usr/bin/env node
// Clones Effect's source, at the version this workspace pins, into
// `.reference/effect/`. Agents check Effect APIs against it (see
// `.agents/rules/effect.md`). Safe to re-run: it does nothing when the
// checkout already matches, and replaces it when the pin has moved.

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const target = join(root, ".reference", "effect")
const repository = "https://github.com/Effect-TS/effect.git"

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))

// Collect every `effect` pin in the workspace; they must agree.
const pins = new Map()
for (const group of ["apps", "packages"]) {
  const dir = join(root, group)
  if (!existsSync(dir)) continue
  for (const name of readdirSync(dir)) {
    const manifest = join(dir, name, "package.json")
    if (!existsSync(manifest)) continue
    const pkg = readJson(manifest)
    const version = pkg.dependencies?.effect ?? pkg.devDependencies?.effect
    if (version !== undefined) pins.set(`${group}/${name}`, version)
  }
}

const versions = new Set(pins.values())
if (versions.size === 0) {
  console.error("No workspace package depends on `effect`.")
  process.exit(1)
}
if (versions.size > 1) {
  console.error("Workspace packages pin different `effect` versions:")
  for (const [where, version] of pins) console.error(`  ${where}: ${version}`)
  process.exit(1)
}
const [version] = versions
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`\`effect\` must be pinned to an exact version, found "${version}".`)
  process.exit(1)
}

const checkoutManifest = join(target, "packages", "effect", "package.json")
if (existsSync(checkoutManifest) && readJson(checkoutManifest).version === version) {
  console.log(`.reference/effect is already at effect@${version}.`)
  process.exit(0)
}

if (existsSync(target)) {
  console.log("Removing the outdated .reference/effect checkout.")
  rmSync(target, { recursive: true, force: true })
}

const tag = `effect@${version}`
console.log(`Cloning ${repository} at ${tag} into .reference/effect ...`)
execFileSync(
  "git",
  [
    "-c",
    "advice.detachedHead=false",
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    tag,
    repository,
    target
  ],
  {
    stdio: "inherit"
  }
)
console.log(`.reference/effect is at ${tag}.`)
