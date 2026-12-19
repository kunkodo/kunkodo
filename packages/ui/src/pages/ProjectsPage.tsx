import type { Project, ProjectId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { FolderOpen, Plus } from "lucide-react"
import { type FormEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Alert, AlertDescription } from "../components/ui/alert.tsx"
import { Button, buttonVariants } from "../components/ui/button.tsx"
import { Input } from "../components/ui/input.tsx"
import { Label } from "../components/ui/label.tsx"
import { useApp } from "../AppContext.tsx"
import { useNotConnected } from "../hooks/useConnection.ts"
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
  /** Why nothing can be registered or removed now, such as no connection. */
  readonly unavailable?: string | undefined
}

function RegisterForm({
  onRegister,
  pickFolder,
  unavailable
}: Pick<ProjectsViewProps, "onRegister" | "pickFolder" | "unavailable">) {
  const id = useId()
  const pathField = useRef<HTMLInputElement>(null)
  const nameField = useRef<HTMLInputElement>(null)
  const [name, setName] = useState("")
  const [path, setPath] = useState("")
  const [checked, setChecked] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const problems = checked ? checkProject({ name, path }) : {}
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (pending || unavailable !== undefined) return
    setChecked(true)
    const found = checkProject({ name, path })
    // The first field to fix takes the keyboard.
    if (found.path !== undefined) return pathField.current?.focus()
    if (found.name !== undefined) return nameField.current?.focus()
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
            onChange={(event) => {
              setError(undefined)
              setPath(event.target.value)
            }}
            // Kept as sent until the answer: what was registered is cleared then.
            readOnly={pending}
            aria-invalid={problems.path !== undefined}
            aria-describedby={problems.path === undefined ? undefined : `${id}-path-problem`}
            spellCheck={false}
            autoComplete="off"
          />
          {pickFolder === undefined ? null : (
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() =>
                pickFolder().then(
                  (chosen) => {
                    if (chosen === undefined) return
                    setError(undefined)
                    setPath(chosen)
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
        <Label htmlFor={`${id}-name`}>Name (optional)</Label>
        <Input
          id={`${id}-name`}
          ref={nameField}
          value={name}
          // The folder's name, until another is typed: a suggestion only.
          placeholder={folderName(path.trim())}
          onChange={(event) => {
            setError(undefined)
            setName(event.target.value)
          }}
          readOnly={pending}
          aria-invalid={problems.name !== undefined}
          aria-describedby={`${id}-name-help${problems.name === undefined ? "" : ` ${id}-name-problem`}`}
          autoComplete="off"
        />
        {problems.name === undefined ? null : (
          <p id={`${id}-name-problem`} className="text-xs text-destructive">
            {problems.name}
          </p>
        )}
        <p id={`${id}-name-help`} className="text-xs text-muted-foreground">
          The folder's name unless you give another.
        </p>
      </div>
      {error === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={pending || unavailable !== undefined}
          focusableWhenDisabled
          aria-describedby={unavailable === undefined ? undefined : `${id}-unavailable`}
        >
          <Plus />
          {pending ? "Registering…" : "Register"}
        </Button>
        {unavailable === undefined ? null : (
          <p id={`${id}-unavailable`} className="text-xs text-muted-foreground">
            {unavailable}
          </p>
        )}
      </div>
    </form>
  )
}

function ProjectItem({
  row,
  onRemove,
  onRemoved,
  unavailable
}: {
  readonly row: ProjectRow
  readonly onRemove: ProjectsViewProps["onRemove"]
  /** After the row's project is gone, and with it the focused button. */
  readonly onRemoved: () => void
  readonly unavailable: string | undefined
}) {
  const { project, openSessions } = row
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const id = useId()
  const removeButton = useRef<HTMLButtonElement>(null)
  const keepButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (confirming) keepButton.current?.focus()
  }, [confirming])
  // The Agent Manager refuses to remove a project with open sessions.
  const blocked =
    unavailable ??
    (openSessions === 0
      ? undefined
      : `Close its ${openSessions === 1 ? "open session" : `${openSessions} open sessions`} first.`)
  const cancel = () => {
    setConfirming(false)
    // Back where the engineer started.
    removeButton.current?.focus()
  }
  const remove = async () => {
    // A session opened, or the connection dropped, since the question was asked.
    if (blocked !== undefined || pending) return
    setPending(true)
    setError(undefined)
    try {
      await onRemove(project.id)
      onRemoved()
    } catch (cause) {
      setError(describeError(cause))
      setConfirming(false)
      removeButton.current?.focus()
    } finally {
      setPending(false)
    }
  }
  return (
    <li className="flex flex-col gap-2 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex min-w-40 flex-1 basis-48 flex-col">
          <span className="truncate text-sm font-medium" title={project.name}>
            {project.name}
          </span>
          {/* Whole, wrapped where it must: the folder's own name stays in sight. */}
          <span className="font-mono text-xs wrap-anywhere text-muted-foreground">
            {project.path}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-muted-foreground">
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
            ref={removeButton}
            variant="destructive"
            size="sm"
            disabled={pending || confirming || blocked !== undefined}
            focusableWhenDisabled
            onClick={() => {
              setError(undefined)
              setConfirming(true)
            }}
            aria-label={`Remove ${project.name}`}
            aria-expanded={confirming}
            aria-describedby={
              [
                blocked === undefined ? "" : `${id}-blocked`,
                error === undefined ? "" : `${id}-error`
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
          >
            Remove
          </Button>
        </div>
      </div>
      {blocked === undefined ? null : (
        <p id={`${id}-blocked`} className="text-xs text-muted-foreground">
          {blocked}
        </p>
      )}
      {confirming ? (
        <div
          role="group"
          aria-label={`Remove ${project.name}`}
          className="flex flex-wrap items-center gap-2 rounded-md border bg-card p-2 text-sm"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !pending) cancel()
          }}
        >
          <p className="min-w-0 flex-1 basis-48 wrap-anywhere">
            Remove <strong>{project.name}</strong>? Its closed sessions stay; nothing in the folder
            is touched.
          </p>
          <Button
            variant="destructive"
            size="sm"
            disabled={pending || blocked !== undefined}
            focusableWhenDisabled
            aria-describedby={blocked === undefined ? undefined : `${id}-blocked`}
            onClick={() => void remove()}
          >
            {pending ? "Removing…" : "Remove project"}
          </Button>
          <Button ref={keepButton} variant="outline" size="sm" disabled={pending} onClick={cancel}>
            Keep
          </Button>
        </div>
      ) : null}
      {error === undefined ? null : (
        <Alert variant="destructive" id={`${id}-error`}>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </li>
  )
}

/**
 * The projects page: the registered projects, a form to register one by its
 * folder, and removing one, confirmed on its row. The Agent Manager refuses
 * to remove a project with open sessions, so Remove waits until they are
 * closed, and says so.
 */
export function ProjectsView({
  projects,
  ready,
  onRegister,
  onRemove,
  pickFolder,
  unavailable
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
                unavailable={unavailable}
              />
            ))}
          </ul>
        )}
      </section>
      <RegisterForm onRegister={onRegister} pickFolder={pickFolder} unavailable={unavailable} />
    </Page>
  )
}

export function ProjectsPage() {
  const { client, config } = useApp()
  const { projects, ready } = useProjects()
  const { sessions } = useSessionSummaries()
  const unavailable = useNotConnected()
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
      unavailable={unavailable}
    />
  )
}
