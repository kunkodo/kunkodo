import { MachineCredential } from "@kunkodo/protocol"
import { Effect, Redacted, Schema } from "effect"
import { join } from "node:path"
import { writePrivateFile } from "./PrivateFile.ts"
import { hasDirectory, readSecretFile } from "./SecretFile.ts"

/**
 * The file with this machine's credential at the Workstream Coordinator that
 * it is enrolled with (team-coordinator 0003, 0021): what enrolment answered,
 * `{ "machineId": ..., "secret": ... }`, as JSON. The desktop writes it when
 * the machine joins a team, and it and the Agent Manager read it before each
 * connection. It is a secret, kept by the client token's rules.
 */

/** In the Agent Manager's data directory: `<root>/agent-manager/machine-credential.json`. */
const fileName = "machine-credential.json"
export const machineCredentialPath = (directory: string): string => join(directory, fileName)

/** A few times what it holds: an id, a secret and their names. */
const mostBytes = 1024

const CredentialJson = Schema.fromJsonString(MachineCredential)

export class MachineCredentialError extends Schema.TaggedError<
  MachineCredentialError,
  { readonly brand: unique symbol }
>()("MachineCredentialError", {
  path: Schema.String,
  problem: Schema.Literals(["malformed", "exposed", "unreadable"]),
  cause: Schema.optional(Schema.Defect())
}) {
  // Never what the file holds, nor how it failed to decode, which quotes it.
  override get message() {
    switch (this.problem) {
      case "malformed":
        return `The file at ${this.path} does not hold a machine's credential. Join the team's Workstream Coordinator again.`
      case "exposed":
        return `Other users of this machine can read the credential at ${this.path}. Have the machine revoked, and join the team's Workstream Coordinator again.`
      case "unreadable":
        return `The machine's credential at ${this.path} cannot be read. Check that it is a file of your own and not a link.`
    }
  }
}

/**
 * The credential in the Agent Manager's data directory, or none when this
 * machine has none. One that others could read, or behind a link, is refused,
 * as a client token is.
 */
export const readMachineCredential = Effect.fn("readMachineCredential")(function* (
  directory: string
) {
  const path = machineCredentialPath(directory)
  const failed = (problem: MachineCredentialError["problem"], cause?: unknown) =>
    new MachineCredentialError({ path, problem, cause })
  const unreadable = (cause?: unknown) => failed("unreadable", cause)
  if (!(yield* hasDirectory(directory, unreadable))) return undefined
  const file = yield* readSecretFile(path, mostBytes, unreadable)
  if (file === undefined) return undefined
  if (file.exposed) return yield* failed("exposed")
  const { machineId, secret } = yield* Schema.decodeUnknownEffect(CredentialJson)(file.text).pipe(
    Effect.mapError(() => failed("malformed"))
  )
  return { machineId, secret: Redacted.make(secret) }
})

/** Writes the credential whole, in place of the last, for the engineer's own user alone. */
export const writeMachineCredential = Effect.fn("writeMachineCredential")(function* (
  directory: string,
  credential: MachineCredential
) {
  const text = yield* Schema.encodeEffect(CredentialJson)(credential).pipe(Effect.orDie)
  yield* writePrivateFile(directory, fileName, `${text}\n`)
})
