import { Link } from "@tanstack/react-router"
import { FolderGit2, Plus } from "lucide-react"
import type { WorkstreamProjects as Touched } from "../../lib/workstreamProjects.ts"
import { buttonVariants } from "../ui/button.tsx"

const count = (n: number) => (n === 1 ? "1 session" : `${n} sessions`)

/**
 * The projects a workstream touches, derived from the sessions in it: each
 * with how many of its sessions are there and a way to start another session
 * in it. A project the Agent Manager has not listed, and sessions it does not
 * have, are said as such. While a feed has not caught up (`waiting`), it says
 * so, and an empty list is not taken for none.
 */
export function WorkstreamProjects({
  touched,
  waiting
}: {
  readonly touched: Touched
  /** Why the list may be incomplete now; undefined once both feeds are live. */
  readonly waiting: string | undefined
}) {
  const { projects, unplaced } = touched
  const empty = projects.length === 0 && unplaced.length === 0
  return (
    <div className="flex flex-col gap-1">
      {waiting === undefined ? null : <p className="text-sm text-muted-foreground">{waiting}</p>}
      {empty ? (
        waiting === undefined ? (
          <p className="text-sm text-muted-foreground">
            None yet: a project is touched when one of its sessions is in this workstream.
          </p>
        ) : null
      ) : (
        <ul aria-label="Projects" className="flex flex-col gap-px">
          {projects.map(({ projectId, project, sessions }) => {
            const removed = project?.removedAt !== undefined
            const name = project?.name ?? "A project not known yet"
            return (
              <li key={projectId} className="flex h-7 items-center gap-2 text-sm">
                <FolderGit2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span
                  className={
                    project === undefined
                      ? "min-w-0 truncate text-muted-foreground"
                      : "min-w-0 truncate"
                  }
                  title={project?.path ?? projectId}
                >
                  {name}
                  {project === undefined ? ` (${projectId.slice(-12)})` : null}
                  {removed ? <span className="text-muted-foreground"> (removed)</span> : null}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">{count(sessions)}</span>
                {project === undefined || removed ? null : (
                  <Link
                    to="/projects/$projectId/new"
                    params={{ projectId }}
                    className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
                    aria-label={`New session in ${name}`}
                    title={`New session in ${name}`}
                  >
                    <Plus />
                  </Link>
                )}
              </li>
            )
          })}
          {unplaced.length === 0 ? null : (
            <li className="flex h-7 items-center gap-2 text-sm text-muted-foreground">
              <FolderGit2 aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">
                {unplaced.length === 1
                  ? "1 session whose project is not known (not on this machine)"
                  : `${unplaced.length} sessions whose project is not known (not on this machine)`}
              </span>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
