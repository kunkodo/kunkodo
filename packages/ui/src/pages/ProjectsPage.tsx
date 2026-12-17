import type { Project, ProjectId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { FolderOpen, Plus } from "lucide-react"
import { type FormEvent, useId, useMemo, useRef, useState } from "react"
import { Alert, AlertDescription } from "../components/ui/alert.tsx"
import { Button, buttonVariants } from "../components/ui/button.tsx"
import { Input } from "../components/ui/input.tsx"
import { Label } from "../components/ui/label.tsx"
import { useApp } from "../AppContext.tsx"
import { useProjects, useSessionSummaries } from "../hooks/useLists.ts"
import { describeError } from "../lib/errors.ts"
import { checkProject, folderName, projectName } from "../lib/projectForm.ts"
import { activeProjects } from "../lib/sessions.ts"
import { Page } from "./Page.tsx"

export interface ProjectRow {
  readonly project: Project
  readonly openSessions: number
}

export interface ProjectsViewProps {
  readonly projects: ReadonlyArray<ProjectRow>
  readonly ready: boolean
  /** Registers a project; rejects with the Agent Manager's refusal. */
  readonly onRegister: (input: { readonly name: string; readonly path: string }) => Promise<unknown>
  /** Removes a project; rejects with the Agent Manager's refusal. */
  readonly onRemove: (projectId: ProjectId) => Promise<unknown>
  /** The system's folder dialog, where the host has one. */
  readonly pickFolder?: (() => Promise<string | undefined>) | undefined
}

function RegisterForm({
  onRegister,
  pickFolder
}: Pick<ProjectsViewProps, "onRegister" | "pickFolder">) {
  const id = useId()
  const pathField = useRef<HTMLInputElement>(null)
  const [name, setName] = useState("")
  const [path, setPath] = useState("")
  const [checked, setChecked] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const problems = checked ? checkProject({ name, path }) : {}
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    const found = checkProject({ name, path })
    if (found.name !== undefined || found.path !== undefined) return
    setPending(true)
    setError(undefined)
    try {
      await onRegister({ name: projectName({ name, path }), path: path.trim() })
      setName("")
      setPath("")
      setChecked(false)
      // Ready for the next one.
      pathField.current?.focus()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setPending(false)
    }
  }
  return (
    <form
      aria-labelledby={`${id}-heading`}
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <h2 id={`${id}-heading`} className="text-sm font-medium">
        Register a project
      </h2>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-path`}>Folder</Label>
        <div className="flex gap-2">
          <Input
            id={`${id}-path`}
            ref={pathField}
            value={path}
            placeholder="/Users/you/code/project"
            onChange={(event) => setPath(event.target.value)}
            aria-invalid={problems.path !== undefined}
            aria-describedby={problems.path === undefined ? undefined : `${id}-path-problem`}
            spellCheck={false}
            autoComplete="off"
          />
          {pickFolder === undefined ? null : (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                pickFolder().then(
                  (chosen) => {
                    if (chosen !== undefined) setPath(chosen)
                  },
                  // No dialog, no path: the field stays for typing one.
                  () => undefined
                )
              }
            >
              <FolderOpen />
              Choose…
            </Button>
          )}
        </div>
        {problems.path === undefined ? null : (
          <p id={`${id}-path-problem`} className="text-xs text-destructive">
            {problems.path}
          </p>
        )}
        <p className="text-xs text-muted-foreground">A git repository on this machine.</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input
          id={`${id}-name`}
          value={name}
          // The folder's name, until another is typed: a suggestion only.
          placeholder={folderName(path.trim())}
          onChange={(event) => setName(event.target.value)}
          aria-invalid={problems.name !== undefined}
          aria-describedby={problems.name === undefined ? undefined : `${id}-name-problem`}
          autoComplete="off"
        />
        {problems.name === undefined ? null : (
          <p id={`${id}-name-problem`} className="text-xs text-destructive">
            {problems.name}
          </p>
        )}
      </div>
      {error === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div>
        <Button type="submit" disabled={pending} focusableWhenDisabled>
          <Plus />
          {pending ? "Registering…" : "Register"}
        </Button>
      </div>
    </form>
  )
}

function ProjectItem({
  row,
  onRemove,
  onRemoved
}: {
  readonly row: ProjectRow
  readonly onRemove: ProjectsViewProps["onRemove"]
  /** After the row's project is gone, and with it the focused button. */
  readonly onRemoved: () => void
}) {
  const { project, openSessions } = row
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const errorId = useId()
  const remove = async () => {
    setPending(true)
    setError(undefined)
    try {
      await onRemove(project.id)
      onRemoved()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setPending(false)
    }
  }
  return (
    <li className="flex flex-col gap-2 py-2">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium">{project.name}</span>
          <span className="truncate font-mono text-xs text-muted-foreground">{project.path}</span>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {openSessions === 1 ? "1 open session" : `${openSessions} open sessions`}
        </span>
        <Link
          to="/projects/$projectId/new"
          params={{ projectId: project.id }}
          className={buttonVariants({ variant: "outline", size: "sm" })}
          aria-label={`New session in ${project.name}`}
        >
          <Plus />
          Session
        </Link>
        <Button
          variant="destructive"
          size="sm"
          disabled={pending}
          focusableWhenDisabled
          onClick={remove}
          aria-label={`Remove ${project.name}`}
          aria-describedby={error === undefined ? undefined : errorId}
        >
          {pending ? "Removing…" : "Remove"}
        </Button>
      </div>
      {error === undefined ? null : (
        <Alert variant="destructive" id={errorId}>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </li>
  )
}

/**
 * The projects page: the registered projects, a form to register one by its
 * folder, and removing one. The Agent Manager refuses to remove a project
 * with open sessions, and the page says so on its row.
 */
export function ProjectsView({
  projects,
  ready,
  onRegister,
  onRemove,
  pickFolder
}: ProjectsViewProps) {
  const listHeading = useRef<HTMLHeadingElement>(null)
  return (
    <Page
      title="Projects"
      description="The repositories that sessions work in. Removing a project keeps its closed sessions."
    >
      <section aria-labelledby="registered-projects" className="flex flex-col gap-1">
        <h2
          id="registered-projects"
          ref={listHeading}
          tabIndex={-1}
          className="text-sm font-medium outline-none"
        >
          Registered projects
        </h2>
        {projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {ready ? "No projects yet." : "Loading projects…"}
          </p>
        ) : (
          <ul className="flex flex-col divide-y" data-testid="project-list">
            {projects.map((row) => (
              <ProjectItem
                key={row.project.id}
                row={row}
                onRemove={onRemove}
                onRemoved={() => listHeading.current?.focus()}
              />
            ))}
          </ul>
        )}
      </section>
      <RegisterForm onRegister={onRegister} pickFolder={pickFolder} />
    </Page>
  )
}

export function ProjectsPage() {
  const { client, config } = useApp()
  const { projects, ready } = useProjects()
  const { sessions } = useSessionSummaries()
  const rows = useMemo(
    () =>
      activeProjects(projects).map((project) => ({
        project,
        openSessions: sessions.filter(
          (session) => session.projectId === project.id && session.closedAt === undefined
        ).length
      })),
    [projects, sessions]
  )
  return (
    <ProjectsView
      projects={rows}
      ready={ready}
      onRegister={(input) => client.registerProject(input)}
      onRemove={(projectId) => client.removeProject({ projectId })}
      pickFolder={config.desktop?.pickFolder}
    />
  )
}
