import { Effect, Layer } from "effect"
import { CoordinatorConnection } from "../CoordinatorConnection.ts"

export const fakeCoordinator = (
  start: typeof CoordinatorConnection.Service.start = () =>
    Effect.succeed({ type: "failed", reason: "challenge" })
) => Layer.succeed(CoordinatorConnection, CoordinatorConnection.of({ start }))
