import { Layer } from "effect"
import { AgentDefaultsStore } from "./AgentDefaultsStore.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { CheckerStore } from "./CheckerStore.ts"
import { McpTokens } from "./McpTokens.ts"
import { PermissionStore } from "./PermissionStore.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { QuestionStore } from "./QuestionStore.ts"
import { SessionStore } from "./SessionStore.ts"
import { UpdateLog } from "./UpdateLog.ts"

/** Every store over the Agent Manager's database. Needs a migrated `SqlClient`. */
export const StoresLive = Layer.mergeAll(
  ProjectStore.layer,
  SessionStore.layer,
  UpdateLog.layer,
  PermissionStore.layer,
  QuestionStore.layer,
  AgentDefaultsStore.layer,
  CheckerStore.layer,
  CoordinatorEventStore.layer,
  McpTokens.layer
)
