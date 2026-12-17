import type {
  AgentDefaults,
  AgentOptions,
  AgentStatus,
  Project,
  SessionId
} from "@kunkodo/protocol"
import { useQueries } from "@tanstack/react-query"
import { useNavigate, useParams } from "@tanstack/react-router"
import { type FormEvent, useId, useState } from "react"
import { AgentStatusWarning, LoosensWarning } from "../components/agents/Warnings.tsx"
import { Alert, AlertDescription } from "../components/ui/alert.tsx"
import { Button } from "../components/ui/button.tsx"
import { Input } from "../components/ui/input.tsx"
import { Label } from "../components/ui/label.tsx"
import { RadioGroup, RadioGroupItem } from "../components/ui/radio-group.tsx"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "../components/ui/select.tsx"
import { useApp } from "../AppContext.tsx"
import { agentDefaultsQuery, agentOptionsQuery, agentStatusQuery } from "../hooks/queries.ts"
import { useProjects } from "../hooks/useLists.ts"
import { agentName, agentProblem, agents, type KnownAgent } from "../lib/agents.ts"
import { describeError } from "../lib/errors.ts"
import { Page } from "./Page.tsx"

/** What the page knows of one agent, each part as it arrives. */
export interface AgentChoices {
  readonly status?: AgentStatus | undefined
  /** Why the status could not be read. */
  readonly statusError?: unknown
  readonly options?: AgentOptions | undefined
  /** Why the modes and models could not be read. */
  readonly optionsError?: unknown
  readonly defaults?: AgentDefaults | undefined
  /** Why the default mode could not be read. */
  readonly defaultsError?: unknown
}

export interface NewSession {
  readonly agent: KnownAgent
  readonly checkout: "worktree" | "shared"
  readonly model?: string
  readonly mode?: string
  readonly title?: string
}

export interface NewSessionFormProps {
  readonly project: Project
  readonly choices: Readonly<Record<KnownAgent, AgentChoices>>
  /** Creates the session; rejects with the Agent Manager's refusal. */
  readonly onCreate: (session: NewSession) => Promise<unknown>
}

const statusLine = ({ status, statusError }: AgentChoices): string => {
  if (status === undefined) return statusError === undefined ? "Checking…" : "Could not be checked"
  const problem = agentProblem(status)
  if (problem !== undefined)
    return problem.kind === "missing"
      ? "Not installed"
      : problem.kind === "too-old"
        ? `${status.found ? status.version : ""} is too old`
        : "Not logged in"
  return status.found ? `Version ${status.version}` : ""
}

const modelsNote = (agent: KnownAgent, options: AgentOptions): string | undefined => {
  if (options.modelsFrom !== "fallback") return undefined
  return options.models.length === 0
    ? `${agentName(agent)} could not be asked for its models, so only its default can be chosen.`
    : `${agentName(agent)} could not be asked for its models. These are the names it is known to take.`
}

/**
 * Starting a session in a project: the agent, its model and mode (asked of
 * the agent, `GetAgentOptions`), and a worktree of its own or the project's
 * shared checkout. A mode that loosens permissions is warned about before
 * it is chosen, and a session starts only in a mode the form has shown.
 */
export function NewSessionForm({ project, choices, onCreate }: NewSessionFormProps) {
  const id = useId()
  const [agent, setAgent] = useState<KnownAgent>("claude")
  // Unset until the engineer chooses: then the agent's own defaults apply.
  const [model, setModel] = useState<string | null>(null)
  const [mode, setMode] = useState<string | undefined>(undefined)
  const [checkout, setCheckout] = useState<"worktree" | "shared">("worktree")
  const [title, setTitle] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const { status, statusError, options, optionsError, defaults, defaultsError } = choices[agent]
  const modes = options?.modes ?? []
  const models = options?.models ?? []
  // Shown and sent: the engineer's choice, else the agent's default once it
  // is known. The default is sent too, so that a default changed elsewhere
  // meanwhile cannot give the session another mode than the one shown.
  const modeId =
    mode ??
    (defaults !== undefined && modes.some((m) => m.id === defaults.mode)
      ? defaults.mode
      : undefined)
  const chosenMode = modes.find((m) => m.id === modeId)
  const note = options === undefined ? undefined : modelsNote(agent, options)
  // Whether a mode loosens permissions comes with the models (GetAgentOptions).
  // Until the mode and that are known, the engineer has not seen what the
  // session would be allowed, nor its warning.
  const waitingFor =
    chosenMode !== undefined
      ? undefined
      : options === undefined && optionsError === undefined
        ? `Waiting for ${agentName(agent)}'s modes…`
        : defaults === undefined && defaultsError === undefined
          ? `Waiting for ${agentName(agent)}'s default mode…`
          : `${agentName(agent)}'s mode is not known, so a session cannot be started.`

  const chooseAgent = (next: KnownAgent) => {
    setAgent(next)
    setModel(null)
    setMode(undefined)
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (chosenMode === undefined) return
    setPending(true)
    setError(undefined)
    const trimmed = title.trim()
    try {
      await onCreate({
        agent,
        checkout,
        ...(model === null ? {} : { model }),
        mode: chosenMode.id,
        ...(trimmed.length === 0 ? {} : { title: trimmed })
      })
    } catch (cause) {
      setError(describeError(cause))
      setPending(false)
    }
  }

  return (
    <form onSubmit={submit} aria-label="New session" className="flex flex-col gap-5">
      <fieldset className="flex flex-col gap-2">
        <legend id={`${id}-agent-label`} className="mb-2 text-sm font-medium">
          Agent
        </legend>
        <RadioGroup
          aria-labelledby={`${id}-agent-label`}
          value={agent}
          onValueChange={(value) => chooseAgent(value as KnownAgent)}
          className="grid-cols-2"
        >
          {agents.map((candidate) => (
            <Label
              key={candidate}
              className="items-start rounded-lg border p-2.5 has-data-checked:border-primary"
            >
              <RadioGroupItem value={candidate} />
              <span className="flex flex-col gap-1">
                <span>{agentName(candidate)}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {statusLine(choices[candidate])}
                </span>
              </span>
            </Label>
          ))}
        </RadioGroup>
        {status === undefined ? null : <AgentStatusWarning agent={agent} status={status} />}
        {status !== undefined || statusError === undefined ? null : (
          <Alert variant="destructive">
            <AlertDescription>
              {agentName(agent)} could not be checked: {describeError(statusError)}
            </AlertDescription>
          </Alert>
        )}
      </fieldset>

      {optionsError === undefined || options !== undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>
            {agentName(agent)}'s modes and models could not be read: {describeError(optionsError)}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-1.5">
          <Label id={`${id}-model-label`} htmlFor={`${id}-model`}>
            Model
          </Label>
          <Select
            value={model}
            onValueChange={(value) => setModel(value)}
            items={[
              { value: null, label: "Agent's default" },
              ...models.map((m) => ({ value: m.id, label: m.name }))
            ]}
            disabled={options === undefined}
          >
            <SelectTrigger id={`${id}-model`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-model-label`}>
              <SelectItem value={null}>Agent's default</SelectItem>
              {models.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            {options === undefined && optionsError === undefined
              ? `Asking ${agentName(agent)} for its models…`
              : (note ??
                models.find((m) => m.id === model)?.description ??
                "The model the agent picks when none is named.")}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label id={`${id}-mode-label`} htmlFor={`${id}-mode`}>
            Mode
          </Label>
          <Select
            value={modeId ?? null}
            onValueChange={(value) => {
              if (value !== null) setMode(value)
            }}
            items={modes.map((m) => ({ value: m.id, label: m.name }))}
            disabled={modes.length === 0}
          >
            <SelectTrigger id={`${id}-mode`} className="w-full">
              <SelectValue placeholder="The agent's default" />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-mode-label`}>
              {modes.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            {chosenMode?.description ??
              (defaults?.mode === modeId && modeId !== undefined
                ? "The default mode."
                : "The agent's default mode.")}
          </p>
        </div>
      </div>
      {chosenMode === undefined ? null : <LoosensWarning agent={agent} mode={chosenMode} />}

      <fieldset className="flex flex-col gap-2">
        <legend id={`${id}-checkout-label`} className="mb-2 text-sm font-medium">
          Checkout
        </legend>
        <RadioGroup
          aria-labelledby={`${id}-checkout-label`}
          value={checkout}
          onValueChange={(value) => setCheckout(value as "worktree" | "shared")}
        >
          <Label className="items-start font-normal">
            <RadioGroupItem value="worktree" />
            <span className="flex flex-col gap-1">
              <span className="font-medium">A worktree of its own</span>
              <span className="text-xs text-muted-foreground">
                On a new branch, kunkodo/&lt;session id&gt;, apart from your checkout.
              </span>
            </span>
          </Label>
          <Label className="items-start font-normal">
            <RadioGroupItem value="shared" />
            <span className="flex flex-col gap-1">
              <span className="font-medium">The project's checkout</span>
              <span className="text-xs text-muted-foreground">
                Works in {project.path}, beside you and other sessions.
              </span>
            </span>
          </Label>
        </RadioGroup>
      </fieldset>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-title`}>Title (optional)</Label>
        <Input
          id={`${id}-title`}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          autoComplete="off"
        />
      </div>

      {defaultsError === undefined || defaults !== undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>
            {agentName(agent)}'s default mode could not be read: {describeError(defaultsError)}
          </AlertDescription>
        </Alert>
      )}
      {error === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={pending || waitingFor !== undefined}
          focusableWhenDisabled
          aria-describedby={waitingFor === undefined ? undefined : `${id}-waiting`}
        >
          {pending ? "Starting…" : `Start ${agentName(agent)} session`}
        </Button>
        {waitingFor === undefined ? null : (
          <p id={`${id}-waiting`} className="text-xs text-muted-foreground">
            {waitingFor}
          </p>
        )}
      </div>
    </form>
  )
}

export interface NewSessionViewProps extends Omit<NewSessionFormProps, "project"> {
  readonly project: Project | undefined
  readonly ready: boolean
}

export function NewSessionView({ project, ready, ...form }: NewSessionViewProps) {
  if (project === undefined || project.removedAt !== undefined)
    return ready ? (
      <Page title="No such project" description="This project is not registered." />
    ) : (
      <Page title="Loading the project…" />
    )
  return (
    <Page title="New session" description={`In ${project.name}`}>
      <NewSessionForm project={project} {...form} />
    </Page>
  )
}

/** The choices for both agents, read with TanStack Query (prefetched by the route). */
const useAgentChoices = (): Record<KnownAgent, AgentChoices> => {
  const { client } = useApp()
  const results = useQueries({
    queries: agents.flatMap((agent) => [
      agentStatusQuery(client, agent),
      agentOptionsQuery(client, agent),
      agentDefaultsQuery(client, agent)
    ])
  })
  const of = (index: number): AgentChoices => {
    const [status, options, defaults] = results.slice(index * 3, index * 3 + 3)
    return {
      status: status?.data as AgentStatus | undefined,
      statusError: status?.error ?? undefined,
      options: options?.data as AgentOptions | undefined,
      optionsError: options?.error ?? undefined,
      defaults: defaults?.data as AgentDefaults | undefined,
      defaultsError: defaults?.error ?? undefined
    }
  }
  return Object.fromEntries(agents.map((agent, index) => [agent, of(index)])) as Record<
    KnownAgent,
    AgentChoices
  >
}

export function NewSessionPage() {
  const { client } = useApp()
  const { projectId } = useParams({ from: "/projects/$projectId/new" })
  const { projects, ready } = useProjects()
  const navigate = useNavigate()
  const choices = useAgentChoices()
  const project = projects.find((candidate) => candidate.id === projectId)
  return (
    <NewSessionView
      // A new form for another project.
      key={projectId}
      project={project}
      ready={ready}
      choices={choices}
      onCreate={async (input) => {
        if (project === undefined) return
        const session = await client.createSession({ projectId: project.id, ...input })
        await navigate({
          to: "/sessions/$sessionId",
          params: { sessionId: session.id satisfies SessionId }
        })
      }}
    />
  )
}
