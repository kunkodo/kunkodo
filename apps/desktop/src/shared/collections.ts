/**
 * The version of what the cache holds: the rows of `@kunkodo/client`'s
 * collections and its checkpoints, together (client decision 0013). Raise it
 * when either changes shape: each collection then starts again from empty and
 * replays from the service.
 */
export const cacheSchemaVersion = 6

/**
 * The ids of `@kunkodo/client`'s collections, which name the cache's tables:
 * the projects, session list, transcripts, and Coordinator projections.
 */
export const isCollectionId = (id: unknown): boolean =>
  typeof id === "string" &&
  (id === "projects" ||
    id === "sessions" ||
    id === "workstreams" ||
    id === "workstream-entries" ||
    id === "session-attachments" ||
    id === "subscriptions" ||
    id === "events" ||
    id === "forge-items" ||
    /^transcript:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
