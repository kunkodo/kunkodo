import {
  Enrollment,
  enrollmentPath,
  MachineCredential,
  type CoordinatorUrl
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"

export class JoinCoordinatorFailed extends Schema.TaggedError<
  JoinCoordinatorFailed,
  { readonly brand: unique symbol }
>()("JoinCoordinatorFailed", {
  reason: Schema.Literals([
    "refused",
    "unconfirmed",
    "settings",
    "running_service",
    "enrolled_running_service",
    "already_joined",
    "not_joined",
    "selection_changed",
    "own_address",
    "invalid_address",
    "manager_unavailable",
    "unavailable"
  ])
}) {
  override get message() {
    switch (this.reason) {
      case "already_joined":
        return "This desktop is already joined to a team Coordinator. Leave it before joining another."
      case "not_joined":
        return "Join a team Coordinator to bring over workstreams from this desktop."
      case "selection_changed":
        return "The selected Coordinator or its machine credential changed. Check the selected Coordinator and try again."
      case "own_address":
        return "That address is this desktop’s local Coordinator. Enter the team Coordinator’s address."
      case "invalid_address":
        return "Enter an HTTPS Coordinator address or an HTTP address at a literal loopback address."
      case "manager_unavailable":
        return "The Agent Manager could not be asked, so nothing was sent to the team Coordinator."
      case "unavailable":
        return "The local Coordinator or the team Coordinator could not be reached, so nothing was imported."
      case "enrolled_running_service":
        return "The machine enrolled, but a local service could not stop. The code was used. Ask an admin to revoke the machine left by this attempt and get a new code."
      case "refused":
        return "The Coordinator refused the enrolment code. Ask for a new code."
      case "unconfirmed":
        return "The Coordinator did not confirm enrolment. Treat the code as used. Ask for a new code and have an admin revoke any machine left by this attempt."
      case "settings":
        return "The machine enrolled, but its settings could not be saved. Get a new code after an admin revokes the machine left by this attempt."
      case "running_service":
        return "A local service could not stop. Check its status before moving to another Coordinator."
    }
  }
}

const unconfirmed = () => new JoinCoordinatorFailed({ reason: "unconfirmed" })
const CredentialJson = Schema.fromJsonString(MachineCredential)

/** The one-time code is submitted once, to the address the engineer entered. */
export const enrollCoordinator = Effect.fn("enrollCoordinator")(function* (
  url: CoordinatorUrl,
  enrollment: typeof Enrollment.Type,
  fetchRequest: typeof fetch = fetch
) {
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Enrollment))(enrollment).pipe(
    Effect.mapError(() => new JoinCoordinatorFailed({ reason: "refused" }))
  )
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      fetchRequest(`${url}${enrollmentPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      }),
    catch: unconfirmed
  })
  if (response.status === 401) {
    yield* Effect.tryPromise({
      try: () => response.body?.cancel() ?? Promise.resolve(),
      catch: unconfirmed
    }).pipe(
      // A refusal is definite even if the other side closed while we discarded its body.
      Effect.ignore
    )
    return yield* new JoinCoordinatorFailed({ reason: "refused" })
  }
  if (!response.ok || response.body === null) return yield* unconfirmed()
  const reader = response.body.getReader()
  const text = yield* Effect.tryPromise({
    try: async () => {
      const decoder = new TextDecoder()
      let size = 0
      let json = ""
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) return json + decoder.decode()
          size += value.byteLength
          if (size > 1024) throw unconfirmed()
          json += decoder.decode(value, { stream: true })
        }
      } finally {
        await reader.cancel()
      }
    },
    catch: unconfirmed
  })
  return yield* Schema.decodeEffect(CredentialJson)(text).pipe(Effect.mapError(unconfirmed))
})
