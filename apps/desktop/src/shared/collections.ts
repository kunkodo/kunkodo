/**
 * The version of what the cache holds: the rows of `@kunkodo/client`'s
 * collections and its checkpoints, together (client decision 0013). Raise it
 * when either changes shape: each collection then starts again from empty and
 * replays from the Agent Manager.
 */
export const cacheSchemaVersion = 1

/**
 * The ids of `@kunkodo/client`'s collections, which name the cache's tables:
 * the projects, the session list, and each session's transcript.
 */
export const isCollectionId = (id: unknown): boolean =>
  typeof id === "string" &&
  (id === "projects" ||
    id === "sessions" ||
    /^transcript:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
