import type { AgentDefaults, AgentOptions, AgentStatus } from "@kunkodo/protocol"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { useEffect, useId } from "react"
import {
  CheckerSettingsSection,
  type CheckerSettingsProps
} from "../components/agents/CheckerSettings.tsx"
import { AgentStatusWarning, LoosensWarning, ModeOption } from "../components/agents/Warnings.tsx"
import {
  IntegrationsSection,
  type IntegrationsSectionProps
} from "../components/integrations/IntegrationsSection.tsx"
import { Alert, AlertDescription } from "../components/ui/alert.tsx"
import { Button } from "../components/ui/button.tsx"
import { Label } from "../components/ui/label.tsx"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "../components/ui/select.tsx"
import { useApp, useStore } from "../AppContext.tsx"
import { useDraft } from "../AppMemory.tsx"
import { agentDefaultsQuery, agentOptionsQuery, agentStatusQuery } from "../hooks/queries.ts"
import { useNotConnected } from "../hooks/useConnection.ts"
import { useIntegrations } from "../hooks/useForge.ts"
import { useCoordinatorProblem } from "../hooks/useWorkstreams.ts"
import { agentName, agents, type KnownAgent } from "../lib/agents.ts"
import { describeError } from "../lib/errors.ts"
import { configValueName } from "../lib/options.ts"
import { Page } from "./Page.tsx"

export interface AgentSettings {
  readonly status?: AgentStatus | undefined
  /** Why the status could not be read. */
  readonly statusError?: unknown
  readonly options?: AgentOptions | undefined
  readonly defaults?: AgentDefaults | undefined
  /** Why the modes or the default could not be read. */
  readonly error?: unknown
  /** Whether the status is being asked for. */
  readonly checking?: boolean | undefined
}

export interface SettingsViewProps {
  readonly agents: Readonly<Record<KnownAgent, AgentSettings>>
  /** Makes a mode the agent's default; rejects with the Agent Manager's refusal. */
  readonly onSetDefaultMode: (agent: KnownAgent, mode: string) => Promise<unknown>
  /** Asks again for what could not be read of an agent. */
  readonly onRetry?: ((agent: KnownAgent) => void) | undefined
  /** Why nothing can be saved now, such as no connection to the Agent Manager. */
  readonly unavailable?: string | undefined
  /** The checker's settings, and saving them. */
  readonly checker?: Omit<CheckerSettingsProps, "agents" | "unavailable"> | undefined
  /** The Workstream Coordinator's integrations, and their tokens. */
  readonly integrations?: IntegrationsSectionProps | undefined
  readonly writeTokens?: IntegrationsSectionProps | undefined
}

const statusText = (status: AgentStatus): string =>
  status.found
    ? [
        `Version ${status.version} at ${status.path}`,
        status.loggedIn ? "logged in" : "not logged in",
        ...(status.plan === undefined ? [] : [`plan: ${status.plan}`])
      ].join(", ")
    : "Not installed"

function AgentSection({
  agent,
  settings,
  onSetDefaultMode,
  onRetry,
  unavailable
}: {
  readonly agent: KnownAgent
  readonly settings: AgentSettings
  readonly onSetDefaultMode: SettingsViewProps["onSetDefaultMode"]
  readonly onRetry: SettingsViewProps["onRetry"]
  readonly unavailable: string | undefined
}) {
  const id = useId()
  const { status, statusError, options, defaults, error } = settings
  // The section's state outlives the page, as a save does: a choice not saved
  // yet, and a save under way (its token), with how it ended.
  const [state, setState] = useDraft<SectionState>(`settings:${agent}`, idle)
  const { chosen, saving, saved = false, failure } = state
  const pending = saving !== undefined
  const modes = options?.modes ?? []
  const selected = chosen ?? defaults?.mode
  const mode = modes.find((m) => m.id === selected)
  const changed = defaults !== undefined && selected !== undefined && selected !== defaults.mode
  const save = async () => {
    if (selected === undefined || !changed || pending || unavailable !== undefined) return
    const token = crypto.randomUUID()
    // The select is locked meanwhile: what shows is what was sent.
    setState({ chosen: selected, saving: token })
    /** Ends this save only: a later one, or a newer choice, is left alone. */
    const settle = (next: SectionState) =>
      setState((current) => (current.saving === token ? next : current))
    try {
      await onSetDefaultMode(agent, selected)
      settle({ saved: true })
    } catch (cause) {
      settle({ chosen: selected, failure: describeError(cause, configValueName(options)) })
    }
  }
  const name = agentName(agent)
  const loading = (options === undefined || defaults === undefined) && error === undefined
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          {name}
        </h2>
        <p className="text-xs break-all text-muted-foreground">
          {status !== undefined
            ? statusText(status)
            : statusError === undefined
              ? "Checking…"
              : `Could not be checked: ${describeError(statusError)}`}
        </p>
      </div>
      {status === undefined ? null : (
        <AgentStatusWarning
          agent={agent}
          status={status}
          onCheckAgain={retry(onRetry, agent)}
          checking={settings.checking}
          unavailable={unavailable}
        />
      )}
      {error === undefined && statusError === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col items-start gap-1.5">
            {error === undefined ? null : <span>{describeError(error)}</span>}
            {onRetry === undefined ? null : (
              <Button type="button" variant="outline" size="xs" onClick={() => onRetry(agent)}>
                Retry
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      <div className="flex flex-col gap-1.5">
        <Label id={`${id}-mode-label`} htmlFor={`${id}-mode`}>
          Default mode
        </Label>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={selected ?? null}
            onValueChange={(value) => {
              if (value === null || pending) return
              setState(value === defaults?.mode ? idle : { chosen: value })
            }}
            items={modes.map((m) => ({ value: m.id, label: m.name }))}
            // Locked while saving: what is shown is what was sent.
            disabled={modes.length === 0 || defaults === undefined || pending}
          >
            <SelectTrigger id={`${id}-mode`} className="w-56">
              <SelectValue placeholder={loading ? "Loading…" : "Unavailable"} />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-mode-label`}>
              {modes.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  <ModeOption mode={m} standard={m.id === defaults?.standardMode} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            onClick={save}
            disabled={!changed || pending || unavailable !== undefined}
            focusableWhenDisabled
            aria-describedby={unavailable === undefined ? undefined : `${id}-waiting`}
          >
            {pending ? "Saving…" : "Save"}
          </Button>
          <p id={`${id}-waiting`} role="status" className="text-xs text-muted-foreground">
            {pending
              ? null
              : unavailable !== undefined
                ? unavailable
                : changed
                  ? "Not saved yet."
                  : saved
                    ? "Saved."
                    : null}
          </p>
        </div>
        <p className="text-xs text-muted-foreground">
          {mode?.description ?? `The mode of a new ${name} session unless you choose another.`}
        </p>
      </div>
      {mode === undefined ? null : <LoosensWarning agent={agent} mode={mode} />}
      {failure === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}
    </section>
  )
}

interface SectionState {
  readonly chosen?: string
  /** The token of the save under way. */
  readonly saving?: string
  readonly saved?: boolean
  readonly failure?: string
}

const idle: SectionState = {}

const retry = (onRetry: SettingsViewProps["onRetry"], agent: KnownAgent) =>
  onRetry === undefined ? undefined : () => onRetry(agent)

/**
 * Settings: for each agent, whether its CLI is ready, and the mode that a new
 * session gets when none is chosen (client 0009); and the checker's. A loosening mode may be
 * the default, with the warning shown. A choice not saved yet is marked, and
 * kept while the page is open.
 */
export function SettingsView({
  agents: settings,
  onSetDefaultMode,
  onRetry,
  unavailable,
  checker,
  integrations,
  writeTokens
}: SettingsViewProps) {
  return (
    <Page
      title="Settings"
      description="Each agent's CLI, the mode its new sessions start in, the checker, and integration tokens."
    >
      {agents.map((agent) => (
        <AgentSection
          key={agent}
          agent={agent}
          settings={settings[agent]}
          onSetDefaultMode={onSetDefaultMode}
          onRetry={onRetry}
          unavailable={unavailable}
        />
      ))}
      {checker === undefined ? null : (
        <CheckerSettingsSection {...checker} agents={settings} unavailable={unavailable} />
      )}
      {integrations === undefined ? null : <IntegrationsSection {...integrations} />}
      {writeTokens === undefined ? null : <IntegrationsSection {...writeTokens} writes />}
    </Page>
  )
}

export function SettingsPage() {
  const { client } = useApp()
  const queryClient = useQueryClient()
  const unavailable = useNotConnected()
  const results = useQueries({
    queries: agents.flatMap((agent) => [
      agentStatusQuery(client, agent),
      agentOptionsQuery(client, agent),
      agentDefaultsQuery(client, agent)
    ])
  })
  const settings = Object.fromEntries(
    agents.map((agent, index) => {
      const [status, options, defaults] = results.slice(index * 3, index * 3 + 3)
      return [
        agent,
        {
          status: status?.data as AgentStatus | undefined,
          statusError: status?.error ?? undefined,
          checking: status?.isFetching ?? false,
          options: options?.data as AgentOptions | undefined,
          defaults: defaults?.data as AgentDefaults | undefined,
          error: options?.error ?? defaults?.error ?? undefined
        } satisfies AgentSettings
      ]
    })
  ) as Record<KnownAgent, AgentSettings>
  const checker = useStore(client.checkerSettings)
  const { coordinator, writeTokens } = client
  const writeState = useStore(writeTokens.state)
  const pendingWrites = useStore(writeTokens.pending)
  useEffect(() => writeTokens.open(), [writeTokens])
  const integrations = useIntegrations()
  const pendingIntegrations = useStore(coordinator.pendingIntegrations)
  const coordinatorProblem = useCoordinatorProblem()
  // Read each time the page opens and each time the connection comes back:
  // another client may have changed them. The engineer's edits are the
  // form's, and stay over what is read.
  useEffect(() => {
    if (unavailable !== undefined) return
    const abort = new AbortController()
    void client.getCheckerSettings(abort.signal)
    return () => abort.abort()
  }, [client, unavailable])
  return (
    <SettingsView
      agents={settings}
      unavailable={unavailable}
      checker={{
        state: checker,
        onSave: client.setCheckerSettings,
        onRetry: (key) => void client.retryCheckerSettings(key),
        onReload: () => void client.getCheckerSettings()
      }}
      integrations={{
        state: integrations,
        pending: pendingIntegrations,
        unavailable: coordinatorProblem,
        onSetToken: coordinator.setForgeToken,
        onRemoveToken: coordinator.removeForgeToken,
        onReload: coordinator.refreshIntegrations
      }}
      writeTokens={{
        state: {
          status: writeState.status,
          ...(writeState.snapshot === undefined
            ? {}
            : {
                snapshot: { integrations: writeState.snapshot.accounts, hostsWithoutToken: [] }
              })
        },
        pending: pendingWrites,
        unavailable,
        onSetToken: async (input) => ({ integration: await writeTokens.set(input) }),
        onRemoveToken: writeTokens.remove,
        onReload: writeTokens.refresh
      }}
      onRetry={(agent) =>
        void queryClient.refetchQueries(
          {
            queryKey: ["agent", agent],
            predicate: (query) => query.state.status === "error" || query.queryKey[2] === "status"
          },
          // A check under way is joined, not started again.
          { cancelRefetch: false }
        )
      }
      onSetDefaultMode={async (agent, mode) => {
        const { queryKey } = agentDefaultsQuery(client, agent)
        // No read of the defaults that began before the answer may land after
        // it: one under way now, or started while the save runs, is cancelled,
        // and the answer is the defaults from then on.
        await queryClient.cancelQueries({ queryKey })
        const updated = await client.setAgentDefaultMode({ agent, mode })
        await queryClient.cancelQueries({ queryKey })
        queryClient.setQueryData(queryKey, updated)
      }}
    />
  )
}
