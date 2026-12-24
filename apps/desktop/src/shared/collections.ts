/**
 * The version of what the cache holds: the rows of `@kunkodo/client`'s
 * collections and its checkpoints, together (client decision 0013). Raise it
 * when either changes shape: each collection then starts again from empty and
 * replays from the service.
 */
export const cacheSchemaVersion = 11

/**
 * The ids of `@kunkodo/client`'s collections, which name the cache's tables:
 * the projects, session list, transcripts, enabled workflows and their runs, and
 * Coordinator projections.
 */
export const isCollectionId = (id: unknown): boolean =>
  typeof id === "string" &&
  (id === "projects" ||
    id === "sessions" ||
    id === "workstreams" ||
    id === "workstream-entries" ||
    id === "session-attachments" ||
    id === "team-members" ||
    id === "team-machines" ||
    id === "team-invitations" ||
    id === "subscriptions" ||
    id === "events" ||
    id === "forge-items" ||
    id === "workflow-versions" ||
    id === "workflow-enablements" ||
    id === "workflow-runs" ||
    /^transcript:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
