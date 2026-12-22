import {
  EnablementId,
  PermissionRequestId,
  QuestionRequestId,
  ProjectId,
  SessionId,
  UserMessageId
} from "@kunkodo/protocol"
import { Context, Effect, Layer, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

/**
 * Mints the ids the Agent Manager assigns: UUIDv7, branded per kind. The
 * stores take ids from their callers, because an id is often needed before
 * its row exists (a session's worktree branch is named after its id).
 *
 * The timestamp half comes from Effect's `Clock`, so `TestClock` controls it,
 * and ids from one generator sort in the order they were made.
 */
export class IdGenerator extends Context.Service<
  IdGenerator,
  {
    readonly enablementId: Effect.Effect<EnablementId>
    readonly projectId: Effect.Effect<ProjectId>
    readonly sessionId: Effect.Effect<SessionId>
    readonly permissionRequestId: Effect.Effect<PermissionRequestId>
    readonly questionRequestId: Effect.Effect<QuestionRequestId>
    readonly userMessageId: Effect.Effect<UserMessageId>
    /** What one call of a tool is known by, where no two calls are the same. */
    readonly callId: Effect.Effect<string>
  }
>()("kunkodo/agent-manager/IdGenerator") {
  /** Needs a `SecureRandom`: give it a seeded one for fixed ids in tests. */
  static readonly layerNoDeps = Layer.effect(
    IdGenerator,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom
      // Decoding checks the generator's output against the id's schema. A
      // mismatch is a bug in the generator, so it is a defect.
      const mint = <S extends Schema.Codec<unknown, string>>(schema: S) =>
        random.uuidV7().pipe(Effect.flatMap(Schema.decodeEffect(schema)), Effect.orDie)
      return IdGenerator.of({
        enablementId: mint(EnablementId),
        projectId: mint(ProjectId),
        sessionId: mint(SessionId),
        permissionRequestId: mint(PermissionRequestId),
        questionRequestId: mint(QuestionRequestId),
        userMessageId: mint(UserMessageId),
        callId: mint(Schema.String)
      })
    })
  )

  static readonly layer = IdGenerator.layerNoDeps.pipe(Layer.provide(SecureRandom.layerWebCrypto))
}
