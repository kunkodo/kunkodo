import type { AccessSecret } from "@kunkodo/client"
import {
  type ClientTokenError,
  type DataDirectoryNotOurs,
  dataDirectory,
  type MachineCredentialError,
  machineCredentialPath,
  readClientToken,
  readMachineCredential
} from "@kunkodo/data-directory"
import { CoordinatorUrl, isLoopbackCoordinator } from "@kunkodo/protocol"
import { Config, Effect, FileSystem, Schema } from "effect"

/** The Coordinator is on another machine, and this one has no credential for it. */
export class MachineNotEnrolled extends Schema.TaggedError<
  MachineNotEnrolled,
  { readonly brand: unique symbol }
>()("MachineNotEnrolled", { path: Schema.String }) {
  override get message() {
    return `This machine has no credential for its Workstream Coordinator at ${this.path}. Join the team's Coordinator from the Kunkodo app.`
  }
}

/**
 * Which Workstream Coordinator this Agent Manager writes to, and what it
 * proves there (team-coordinator 0004, 0021), read from the environment:
 *
 * - `KUNKODO_COORDINATOR_URL`: the Coordinator that this machine has joined,
 *   such as `https://team.example`. Plain `http` only at a loopback address
 *   (`CoordinatorUrl`). Unset, it is this machine's own.
 * - `KUNKODO_COORDINATOR_PORT`: where this machine's own listens (default
 *   7430), on `127.0.0.1`.
 *
 * It proves this machine's secret to the one that it has joined, and the local
 * token, which only a program on the same machine can read, to its own. A
 * joined one at a loopback address can be its own too, and takes the token
 * where there is no credential. A credential that cannot be used fails: the
 * token never stands in for it. And one left behind is not looked at while no
 * URL is set. `secret` reads the file anew each time, for each connection.
 */
export const coordinatorAccess = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const joined = yield* Config.schema(CoordinatorUrl, "KUNKODO_COORDINATOR_URL").pipe(
    Config.withDefault(undefined)
  )
  const port = yield* Config.Port("KUNKODO_COORDINATOR_PORT").pipe(Config.withDefault(7430))
  const credentials = yield* dataDirectory("agent-manager")
  const token = readClientToken(yield* dataDirectory("workstream-coordinator"))
  const enrolled = Effect.gen(function* () {
    const credential = yield* readMachineCredential(credentials)
    if (credential !== undefined) return credential
    if (joined !== undefined && isLoopbackCoordinator(joined)) return yield* token
    return yield* new MachineNotEnrolled({ path: machineCredentialPath(credentials) })
  })
  const secret: Effect.Effect<
    AccessSecret,
    ClientTokenError | DataDirectoryNotOurs | MachineCredentialError | MachineNotEnrolled,
    FileSystem.FileSystem
  > = joined === undefined ? token : enrolled
  return {
    /** An origin, with `http` or `https`. */
    address: joined ?? `http://127.0.0.1:${port}`,
    secret: Effect.provideService(secret, FileSystem.FileSystem, fs)
  }
})
