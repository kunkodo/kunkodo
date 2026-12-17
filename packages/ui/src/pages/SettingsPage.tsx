import type { AgentDefaults, AgentOptions, AgentStatus } from "@kunkodo/protocol"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { useId, useState } from "react"
import { AgentStatusWarning, LoosensWarning } from "../components/agents/Warnings.tsx"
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
import { useApp } from "../AppContext.tsx"
import { agentDefaultsQuery, agentOptionsQuery, agentStatusQuery } from "../hooks/queries.ts"
import { agentName, agents, type KnownAgent } from "../lib/agents.ts"
import { describeError } from "../lib/errors.ts"
import { Page } from "./Page.tsx"

export interface AgentSettings {
  readonly status?: AgentStatus | undefined
  /** Why the status could not be read. */
  readonly statusError?: unknown
  readonly options?: AgentOptions | undefined
  readonly defaults?: AgentDefaults | undefined
  /** Why the modes or the default could not be read. */
  readonly error?: unknown
}

export interface SettingsViewProps {
  readonly agents: Readonly<Record<KnownAgent, AgentSettings>>
  /** Makes a mode the agent's default; rejects with the Agent Manager's refusal. */
  readonly onSetDefaultMode: (agent: KnownAgent, mode: string) => Promise<unknown>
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
  onSetDefaultMode
}: {
  readonly agent: KnownAgent
  readonly settings: AgentSettings
  readonly onSetDefaultMode: SettingsViewProps["onSetDefaultMode"]
}) {
  const id = useId()
  const { status, statusError, options, defaults, error } = settings
  const [chosen, setChosen] = useState<string | undefined>(undefined)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const modes = options?.modes ?? []
  const selected = chosen ?? defaults?.mode
  const mode = modes.find((m) => m.id === selected)
  const changed = defaults !== undefined && selected !== undefined && selected !== defaults.mode
  const save = async () => {
    if (selected === undefined) return
    setPending(true)
    setFailure(undefined)
    try {
      await onSetDefaultMode(agent, selected)
      setChosen(undefined)
    } catch (cause) {
      setFailure(describeError(cause))
    } finally {
      setPending(false)
    }
  }
  const name = agentName(agent)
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
      {status === undefined ? null : <AgentStatusWarning agent={agent} status={status} />}
      {error === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>{describeError(error)}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-col gap-1.5">
        <Label id={`${id}-mode-label`} htmlFor={`${id}-mode`}>
          Default mode
        </Label>
        <div className="flex gap-2">
          <Select
            value={selected ?? null}
            onValueChange={(value) => {
              if (value !== null) setChosen(value)
            }}
            items={modes.map((m) => ({ value: m.id, label: m.name }))}
            disabled={modes.length === 0 || defaults === undefined}
          >
            <SelectTrigger id={`${id}-mode`} className="w-56">
              <SelectValue placeholder="Loading…" />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-mode-label`}>
              {modes.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.name}
                  {m.id === defaults?.standardMode ? " (standard)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={save} disabled={!changed || pending} focusableWhenDisabled>
            {pending ? "Saving…" : "Save"}
          </Button>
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

/**
 * Settings: for each agent, whether its CLI is ready, and the mode that a new
 * session gets when none is chosen (client 0009). A loosening mode may be
 * the default, with the warning shown.
 */
export function SettingsView({ agents: settings, onSetDefaultMode }: SettingsViewProps) {
  return (
    <Page title="Settings" description="Each agent's CLI, and the mode its new sessions start in.">
      {agents.map((agent) => (
        <AgentSection
          key={agent}
          agent={agent}
          settings={settings[agent]}
          onSetDefaultMode={onSetDefaultMode}
        />
      ))}
    </Page>
  )
}

export function SettingsPage() {
  const { client } = useApp()
  const queryClient = useQueryClient()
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
          options: options?.data as AgentOptions | undefined,
          defaults: defaults?.data as AgentDefaults | undefined,
          error: options?.error ?? defaults?.error ?? undefined
        } satisfies AgentSettings
      ]
    })
  ) as Record<KnownAgent, AgentSettings>
  return (
    <SettingsView
      agents={settings}
      onSetDefaultMode={async (agent, mode) => {
        const updated = await client.setAgentDefaultMode({ agent, mode })
        queryClient.setQueryData(agentDefaultsQuery(client, agent).queryKey, updated)
      }}
    />
  )
}
