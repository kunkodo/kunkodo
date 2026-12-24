import type {
  AgentDefaults,
  AgentOptions,
  AgentStatus,
  FirstPrompt,
  Project,
  SessionId,
  Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { maxWorkstreamTitleLength } from "@kunkodo/protocol"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { useNavigate, useParams, useRouter } from "@tanstack/react-router"
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react"
import { AgentStatusWarning, LoosensWarning, ModeOption } from "../components/agents/Warnings.tsx"
import { SharingNote } from "../components/team/SharingNote.tsx"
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
import { useAppMemory } from "../AppMemory.tsx"
import { agentDefaultsQuery, agentOptionsQuery, agentStatusQuery } from "../hooks/queries.ts"
import { recheckAgents } from "../hooks/useAgentStatus.ts"
import { useNotConnected } from "../hooks/useConnection.ts"
import { useProjects } from "../hooks/useLists.ts"
import { useSharesTranscript } from "../hooks/useTeam.ts"
import { useCoordinatorProblem, useWorkstreams } from "../hooks/useWorkstreams.ts"
import {
  agentName,
  agentProblem,
  agentReady,
  agents,
  describeProblem,
  type KnownAgent
} from "../lib/agents.ts"
import { describeError, isTagged } from "../lib/errors.ts"
import { watchNavigation } from "../lib/navigation.ts"
import { configValueName, defaultModel, defaultModelLabel } from "../lib/options.ts"
import { groupWorkstreams, stageLabel } from "../lib/workstreams.ts"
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
  readonly firstPrompt: FirstPrompt
}

/** The workstreams a session can start in, as the Coordinator's feed has them. */
export interface WorkstreamChoices {
  /** By stage: active, backlog, then done. */
  readonly list: ReadonlyArray<Pick<Workstream, "id" | "title" | "stage">>
  /** Whether the feed has caught up; until then the list may be short. */
  readonly ready: boolean
  /**
   * Why the Coordinator cannot be used now: the page is not connected to it.
   * Then no existing workstream can be chosen, and a new one is made only if
   * the Agent Manager reaches it when the session starts (0016, 0027).
   */
  readonly unavailable?: string | undefined
  /** Whether teammates will read the session's transcript there (team-coordinator 0005). */
  readonly sharing?: boolean | "unknown" | undefined
}

type WorkstreamChoice = "new" | "existing" | "none"

export interface NewSessionFormProps {
  /** The workstreams to choose from. */
  readonly workstreams: WorkstreamChoices
  readonly project: Project
  readonly choices: Readonly<Record<KnownAgent, AgentChoices>>
  /**
   * Creates the session; rejects with the Agent Manager's refusal. `shown`
   * says whether this form is still on screen: not when the engineer left it,
   * even for another form of the same project at the same address.
   */
  readonly onCreate: (session: NewSession, shown: () => boolean) => Promise<unknown>
  /** Asks again for what could not be read of an agent: its status, modes, models or default. */
  readonly onRetry?: ((agent: KnownAgent) => void) | undefined
  /** Asks again for both agents' status, as after the engineer installed one or logged in. */
  readonly onCheckAgain?: (() => void) | undefined
  /** Whether the agents' status is being asked for. */
  readonly checking?: boolean | undefined
  /** Why no session can be started now, such as no connection to the Agent Manager. */
  readonly unavailable?: string | undefined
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

/** What the engineer chose of an agent's model and mode, kept per agent while the form is open. */
interface Selection {
  /** `null`: the agent's default model. */
  readonly model: string | null
  /** Unset: the engineer's default mode, once it is known. */
  readonly mode?: string
}

const unchosen: Selection = { model: null }

/** Whether the agent may be able to start a session: ready, or not known yet. */
const mayStart = ({ status }: AgentChoices) => status === undefined || agentReady(status)

/** Whether the agent is known to be able to start a session. */
const isReady = ({ status }: AgentChoices) => status !== undefined && agentReady(status)

function RetryButton({ onRetry }: { readonly onRetry: (() => void) | undefined }) {
  if (onRetry === undefined) return null
  return (
    <Button type="button" variant="outline" size="xs" className="mt-1.5" onClick={onRetry}>
      Retry
    </Button>
  )
}

/** Why an existing workstream cannot be chosen while the Coordinator is not connected. */
const notConnectedForExisting = "Not while Kunkodo is not connected to the Workstream Coordinator."

/** What a new workstream means while the Coordinator is not connected (0016, 0027). */
const notConnectedForNew =
  "Kunkodo is not connected to the Workstream Coordinator. Unless it can be reached when the session starts, the session starts without a workstream; you can add it to one from its page later."

/** Why Start waits when an existing workstream was chosen and the Coordinator went. */
const existingWhileNotConnected =
  "Kunkodo is not connected to the Workstream Coordinator, so the session cannot start in an existing workstream. Choose a new one or none, or wait for it."

/**
 * Where the session's record goes: a new workstream (the default, named after
 * the session unless the engineer names it), one that exists, or none
 * (decision 0001). Whether the session got there is read from the
 * Coordinator once it starts (decision 0016).
 */
function WorkstreamPicker({
  id,
  workstreams,
  choice,
  onChoice,
  title,
  onTitle,
  existing,
  onExisting,
  disabled
}: {
  readonly id: string
  readonly workstreams: WorkstreamChoices
  readonly choice: WorkstreamChoice
  readonly onChoice: (choice: WorkstreamChoice) => void
  readonly title: string
  readonly onTitle: (title: string) => void
  readonly existing: WorkstreamId | null
  readonly onExisting: (workstreamId: WorkstreamId | null) => void
  readonly disabled: boolean
}) {
  const { list, ready, unavailable, sharing = false } = workstreams
  const noneToChoose = list.length === 0
  const offline = unavailable !== undefined
  const listNote = offline
    ? notConnectedForExisting
    : noneToChoose
      ? ready
        ? "There are no workstreams yet."
        : "Loading the workstreams…"
      : undefined
  return (
    <fieldset className="flex flex-col gap-2">
      <legend id={`${id}-workstream-label`} className="mb-2 text-sm font-medium">
        Workstream
      </legend>
      <RadioGroup
        aria-labelledby={`${id}-workstream-label`}
        value={choice}
        onValueChange={(value) => onChoice(value as WorkstreamChoice)}
        disabled={disabled}
      >
        <Label className="items-start font-normal">
          <RadioGroupItem value="new" />
          <span className="flex flex-col gap-1">
            <span className="font-medium">A new workstream</span>
            <span className="text-xs text-muted-foreground">
              {offline
                ? notConnectedForNew
                : "Named after the session unless you name it. Active from the start."}
            </span>
          </span>
        </Label>
        <Label className="items-start font-normal">
          <RadioGroupItem
            value="existing"
            disabled={offline || (noneToChoose && existing === null)}
          />
          <span className="flex flex-col gap-1">
            <span className="font-medium">An existing workstream</span>
            <span className="text-xs text-muted-foreground">
              {listNote ?? "A workstream in the backlog or done becomes active."}
            </span>
          </span>
        </Label>
        {choice === "existing" ? (
          <div
            className="flex flex-col gap-1.5 pl-6"
            onKeyDown={(event) => {
              // The picker handles its own arrows; keep them out of the radio group's navigation.
              if (event.key.startsWith("Arrow")) event.stopPropagation()
            }}
          >
            <Label id={`${id}-existing-label`} htmlFor={`${id}-existing`}>
              Workstream to start in
            </Label>
            <Select
              value={existing}
              onValueChange={(value) => onExisting(value as WorkstreamId | null)}
              items={list.map((workstream) => ({
                value: workstream.id,
                label: `${workstream.title} (${stageLabel(workstream.stage)})`
              }))}
              disabled={disabled || noneToChoose || offline}
            >
              <SelectTrigger id={`${id}-existing`} className="w-full">
                <SelectValue placeholder="Choose a workstream" />
              </SelectTrigger>
              <SelectContent aria-labelledby={`${id}-existing-label`}>
                {list.map((workstream) => (
                  <SelectItem key={workstream.id} value={workstream.id}>
                    {workstream.title} ({stageLabel(workstream.stage)})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <Label className="items-start font-normal">
          <RadioGroupItem value="none" />
          <span className="flex flex-col gap-1">
            <span className="font-medium">None</span>
            <span className="text-xs text-muted-foreground">
              You can put the session in a workstream later.
            </span>
          </span>
        </Label>
      </RadioGroup>
      {choice === "new" ? (
        <div className="flex flex-col gap-1.5 pl-6">
          <Label htmlFor={`${id}-workstream-title`}>Workstream title (optional)</Label>
          <Input
            id={`${id}-workstream-title`}
            value={title}
            maxLength={maxWorkstreamTitleLength}
            placeholder="The session's title"
            readOnly={disabled}
            autoComplete="off"
            onChange={(event) => onTitle(event.target.value)}
          />
        </div>
      ) : null}
      {choice === "none" || sharing === false ? null : <SharingNote sharing={sharing} starting />}
    </fieldset>
  )
}

/**
 * Starting a session in a project: the agent, its model and mode (asked of
 * the agent, `GetAgentOptions`), and a worktree of its own or the project's
 * shared checkout. A mode that loosens permissions is marked in the list and
 * warned about once chosen, and a session starts only in a mode the form has
 * shown. An agent that cannot start sessions cannot be chosen: the form says
 * what to do, and checks again when asked (and the shell, when the window
 * comes back into focus). The form starts on the first agent that can start.
 */
export function NewSessionForm({
  project,
  workstreams,
  choices,
  onCreate,
  onRetry,
  onCheckAgain,
  checking = false,
  unavailable
}: NewSessionFormProps) {
  const id = useId()
  // The form's agent: preselected once, then only ever the engineer's pick.
  // A status read never moves the form to another agent: one that becomes
  // unable to start stays chosen, shown disabled, with Start blocked and why.
  const [chosenAgent, setChosenAgent] = useState<KnownAgent | undefined>(undefined)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // Each agent's own, so that switching agent and back finds them again.
  const [selections, setSelections] = useState<Readonly<Record<string, Selection>>>({})
  const [checkout, setCheckout] = useState<"worktree" | "shared">("worktree")
  const [prompt, setPrompt] = useState("")
  // A new workstream unless the engineer chooses otherwise (decision 0001).
  const [workstreamChoice, setWorkstreamChoice] = useState<WorkstreamChoice>("new")
  const [newTitle, setNewTitle] = useState("")
  const [existing, setExisting] = useState<WorkstreamId | null>(null)
  const attempt = useRef<{ input: string; idempotencyKey: string }>(undefined)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  // The preselection: the first agent known to be ready, fixed as soon as one is.
  const ready = agents.find((candidate) => isReady(choices[candidate]))
  // Set while rendering, as React allows for state that follows props: once.
  if (chosenAgent === undefined && ready !== undefined) setChosenAgent(ready)
  // Before any is known to be ready: the first that may be, until the
  // engineer changes something, which fixes it too.
  const agent: KnownAgent =
    chosenAgent ?? ready ?? agents.find((candidate) => mayStart(choices[candidate])) ?? agents[0]
  /** The engineer changed something: the agent shown is theirs now. */
  const touch = () => {
    setError(undefined)
    setChosenAgent((before) => before ?? agent)
  }
  const { status, statusError, options, optionsError, defaults, defaultsError } = choices[agent]
  const { model, mode } = selections[agent] ?? unchosen
  const modes = options?.modes ?? []
  // The default is offered as "no model named"; the model it is, once more,
  // would say the same.
  const defaultEntry = defaultModel(options)
  const models = (options?.models ?? []).filter((m) => m !== defaultEntry)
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
  const problem = status === undefined ? undefined : agentProblem(status)
  // Whether a mode loosens permissions comes with the models (GetAgentOptions).
  // Until the mode and that are known, the engineer has not seen what the
  // session would be allowed, nor its warning.
  const modeUnknown =
    chosenMode === undefined &&
    !(options === undefined && optionsError === undefined) &&
    !(defaults === undefined && defaultsError === undefined)
  const workstream: FirstPrompt["workstream"] =
    workstreamChoice === "none"
      ? { type: "none" }
      : workstreamChoice === "existing"
        ? existing === null
          ? undefined
          : { type: "existing", workstreamId: existing }
        : { type: "new", ...(newTitle.trim() === "" ? {} : { title: newTitle.trim() }) }
  // The engineer's choice stays as it was when the Coordinator goes: Start
  // waits instead, and says why.
  const unchosenWorkstream =
    workstreamChoice === "existing" && workstreams.unavailable !== undefined
      ? existingWhileNotConnected
      : workstream === undefined
        ? "Choose the workstream to start in, or a new one, or none."
        : undefined
  const waitingFor =
    unavailable ??
    unchosenWorkstream ??
    (problem !== undefined
      ? describeProblem(agent, problem)
      : chosenMode !== undefined
        ? undefined
        : options === undefined && optionsError === undefined
          ? `Waiting for ${agentName(agent)}'s modes…`
          : defaults === undefined && defaultsError === undefined
            ? `Waiting for ${agentName(agent)}'s default mode…`
            : `${agentName(agent)}'s mode is not known, so a session cannot be started.`)
  const retry = onRetry === undefined ? undefined : () => onRetry(agent)
  const modelDescription =
    model === null
      ? (defaultEntry?.description ??
        `The model your own ${agentName(agent)} settings choose, or else its recommended one.`)
      : models.find((m) => m.id === model)?.description

  const select = (next: Partial<Selection>) => {
    touch()
    setSelections((before) => ({ ...before, [agent]: { ...(before[agent] ?? unchosen), ...next } }))
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (chosenMode === undefined || waitingFor !== undefined || pending || prompt.trim() === "")
      return
    const selection = {
      agent,
      checkout,
      ...(model === null ? {} : { model }),
      mode: chosenMode.id
    }
    const input = JSON.stringify({ ...selection, prompt, projectId: project.id, workstream })
    const previous = attempt.current
    const idempotencyKey = previous?.input === input ? previous.idempotencyKey : crypto.randomUUID()
    const submitted = { input, idempotencyKey }
    attempt.current = submitted
    setPending(true)
    setError(undefined)
    try {
      await onCreate(
        {
          ...selection,
          firstPrompt: {
            prompt: [{ type: "text", text: prompt }],
            idempotencyKey,
            ...(workstream === undefined ? {} : { workstream })
          }
        },
        () => mounted.current && attempt.current === submitted
      )
    } catch (cause) {
      if (!mounted.current || attempt.current !== submitted) return
      setError(describeError(cause, configValueName(options)))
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
          onValueChange={(value) => {
            setError(undefined)
            setChosenAgent(value as KnownAgent)
          }}
          disabled={pending}
          className="grid-cols-2"
        >
          {agents.map((candidate) => (
            <Label
              key={candidate}
              className="items-start rounded-lg border p-2.5 has-data-checked:border-primary has-data-disabled:opacity-60"
            >
              <RadioGroupItem value={candidate} disabled={!mayStart(choices[candidate])} />
              <span className="flex flex-col gap-1">
                <span>{agentName(candidate)}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {statusLine(choices[candidate])}
                </span>
              </span>
            </Label>
          ))}
        </RadioGroup>
        {agents.map((candidate) => {
          const known = choices[candidate].status
          return known === undefined ? null : (
            <AgentStatusWarning
              key={candidate}
              agent={candidate}
              status={known}
              onCheckAgain={onCheckAgain}
              checking={checking}
              unavailable={unavailable}
            />
          )
        })}
        {status !== undefined || statusError === undefined ? null : (
          <Alert variant="destructive">
            <AlertDescription>
              {agentName(agent)} could not be checked: {describeError(statusError)}
              <RetryButton onRetry={retry} />
            </AlertDescription>
          </Alert>
        )}
      </fieldset>

      {optionsError === undefined || options !== undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>
            {agentName(agent)}'s modes and models could not be read: {describeError(optionsError)}
            <RetryButton onRetry={retry} />
          </AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-1.5">
          <Label id={`${id}-model-label`} htmlFor={`${id}-model`}>
            Model
          </Label>
          <Select
            // Each agent's own list: Base UI would take the other's value as a change.
            key={agent}
            value={model}
            onValueChange={(value) => select({ model: value })}
            items={[
              { value: null, label: defaultModelLabel(options, agent) },
              ...models.map((m) => ({ value: m.id, label: m.name }))
            ]}
            disabled={options === undefined || pending}
          >
            <SelectTrigger id={`${id}-model`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-model-label`}>
              <SelectItem value={null}>{defaultModelLabel(options, agent)}</SelectItem>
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
              : (note ?? modelDescription)}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label id={`${id}-mode-label`} htmlFor={`${id}-mode`}>
            Mode
          </Label>
          <Select
            key={agent}
            value={modeId ?? null}
            onValueChange={(value) => {
              if (value !== null) select({ mode: value })
            }}
            items={modes.map((m) => ({ value: m.id, label: m.name }))}
            disabled={modes.length === 0 || pending}
          >
            <SelectTrigger id={`${id}-mode`} className="w-full">
              <SelectValue placeholder={modeUnknown ? "Unavailable" : "Loading…"} />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-mode-label`}>
              {modes.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  <ModeOption mode={m} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            {chosenMode?.description ??
              (modeUnknown
                ? "The modes could not be read."
                : `Asking for ${agentName(agent)}'s modes…`)}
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
          onValueChange={(value) => {
            touch()
            setCheckout(value as "worktree" | "shared")
          }}
          disabled={pending}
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
              <span className="text-xs wrap-anywhere text-muted-foreground">
                Works in {project.path}, beside you and other sessions.
              </span>
            </span>
          </Label>
        </RadioGroup>
      </fieldset>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-prompt`}>First prompt</Label>
        <textarea
          id={`${id}-prompt`}
          value={prompt}
          onChange={(event) => {
            touch()
            setPrompt(event.target.value)
          }}
          className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          rows={4}
          required
          readOnly={pending}
          autoComplete="off"
        />
      </div>

      <WorkstreamPicker
        id={id}
        workstreams={workstreams}
        choice={workstreamChoice}
        onChoice={(next) => {
          touch()
          setWorkstreamChoice(next)
        }}
        title={newTitle}
        onTitle={(next) => {
          touch()
          setNewTitle(next)
        }}
        existing={existing}
        onExisting={(next) => {
          touch()
          setExisting(next)
        }}
        disabled={pending}
      />

      {defaultsError === undefined || defaults !== undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>
            {agentName(agent)}'s default mode could not be read: {describeError(defaultsError)}
            <RetryButton onRetry={retry} />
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
          disabled={pending || waitingFor !== undefined || prompt.trim() === ""}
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
        {modeUnknown && problem === undefined && unavailable === undefined ? (
          <RetryButton onRetry={retry} />
        ) : null}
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
const useAgentChoices = () => {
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
  return {
    choices: Object.fromEntries(agents.map((agent, index) => [agent, of(index)])) as Record<
      KnownAgent,
      AgentChoices
    >,
    checking: results.some((result, index) => index % 3 === 0 && result.isFetching)
  }
}

/** The workstreams to start in, by stage. */
const useWorkstreamChoices = (): WorkstreamChoices => {
  const { workstreams, ready } = useWorkstreams()
  const unavailable = useCoordinatorProblem()
  const list = useMemo(
    () => groupWorkstreams(workstreams).flatMap((group) => group.workstreams),
    [workstreams]
  )
  const sharing = useSharesTranscript()
  return { list, ready, unavailable, sharing }
}

/** Errors of `CreateSession` that say the agent's status has changed since it was read. */
const agentRefusals = new Set(["AgentCliMissing", "AgentCliTooOld", "AgentNotLoggedIn"])

export function NewSessionPage() {
  const { client } = useApp()
  const memory = useAppMemory()
  const queryClient = useQueryClient()
  const { projectId } = useParams({ from: "/projects/$projectId/new" })
  const { projects, ready } = useProjects()
  const navigate = useNavigate()
  const router = useRouter()
  const { choices, checking } = useAgentChoices()
  const unavailable = useNotConnected()
  const project = projects.find((candidate) => candidate.id === projectId)
  const workstreams = useWorkstreamChoices()
  return (
    <NewSessionView
      // A new form for another project.
      key={projectId}
      project={project}
      ready={ready}
      choices={choices}
      checking={checking}
      unavailable={unavailable}
      workstreams={workstreams}
      onCheckAgain={() => void recheckAgents(queryClient)}
      onRetry={(agent) =>
        void queryClient.refetchQueries(
          {
            queryKey: ["agent", agent],
            predicate: (query) => query.state.status === "error"
          },
          { cancelRefetch: false }
        )
      }
      onCreate={async (input, shown) => {
        if (project === undefined) return
        // Any navigation the engineer begins meanwhile wins, even one whose
        // page is still loading when the answer comes.
        const elsewhere = watchNavigation(router)
        try {
          const session = await client.createSession({ projectId: project.id, ...input })
          // Shown at once, before the list brings it (`SessionPage`).
          memory?.created.set(session.id, session)
          // Read against the Coordinator's feed, which may not have it yet.
          memory?.starts.set(session.id, {
            id: session.id,
            ...(session.workstream === undefined ? {} : { workstream: session.workstream })
          })
          // Only from the form that asked, and only if the engineer has not
          // set off elsewhere since.
          if (!shown() || elsewhere.started()) return
          await navigate({
            to: "/sessions/$sessionId",
            params: { sessionId: session.id satisfies SessionId }
          })
        } catch (cause) {
          // The Agent Manager checked afresh: show what it found, joining a
          // check already under way.
          if (isTagged(cause) && agentRefusals.has(cause._tag))
            void queryClient.refetchQueries(
              { queryKey: agentStatusQuery(client, input.agent).queryKey },
              { cancelRefetch: false }
            )
          throw cause
        } finally {
          elsewhere.stop()
        }
      }}
    />
  )
}
