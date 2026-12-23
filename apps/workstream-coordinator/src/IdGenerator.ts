import { EntryId, EventId, SubscriptionId, WorkflowId, WorkstreamId } from "@kunkodo/protocol"
import { Context, Effect, Layer, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

/**
 * Mints the ids the Coordinator assigns: UUIDv7, branded per kind. The
 * timestamp half comes from Effect's `Clock`, so `TestClock` controls it.
 */
export class IdGenerator extends Context.Service<
  IdGenerator,
  {
    readonly workstreamId: Effect.Effect<WorkstreamId>
    readonly entryId: Effect.Effect<EntryId>
    readonly subscriptionId: Effect.Effect<SubscriptionId>
    readonly eventId: Effect.Effect<EventId>
    readonly workflowId: Effect.Effect<WorkflowId>
  }
>()("kunkodo/workstream-coordinator/IdGenerator") {
  /** Needs a `SecureRandom`. */
  static readonly layerNoDeps = Layer.effect(
    IdGenerator,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom
      // A mismatch with the id's schema is a bug in the generator: a defect.
      const mint = <S extends Schema.Codec<unknown, string>>(schema: S) =>
        random.uuidV7().pipe(Effect.flatMap(Schema.decodeEffect(schema)), Effect.orDie)
      return IdGenerator.of({
        workstreamId: mint(WorkstreamId),
        entryId: mint(EntryId),
        subscriptionId: mint(SubscriptionId),
        eventId: mint(EventId),
        workflowId: mint(WorkflowId)
      })
    })
  )

  static readonly layer = IdGenerator.layerNoDeps.pipe(Layer.provide(SecureRandom.layerWebCrypto))
}
