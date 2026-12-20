import type { CheckerSettingsSave, CheckerSettingsState } from "@kunkodo/client"
import {
  type AgentKind,
  type CheckerSettings,
  type CheckerSettingsChange,
  maxCheckerRulesLength
} from "@kunkodo/protocol"
import { useEffect, useId } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { agentName, agents, type KnownAgent } from "../../lib/agents.ts"
import { describeError } from "../../lib/errors.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"
import { Label } from "../ui/label.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { AgentStatusWarning } from "./Warnings.tsx"
import type { AgentSettings } from "../../pages/SettingsPage.tsx"

/** What the engineer changed and has not saved: only those fields are sent (0019). */
type Edits = CheckerSettingsChange

export interface CheckerSettingsProps {
  readonly state: CheckerSettingsState
  /** Each agent's status and models, as the agents' sections have them. */
  readonly agents: Readonly<Record<KnownAgent, AgentSettings>>
  readonly onSave: (save: CheckerSettingsSave) => Promise<unknown>
  /** Sends the latest save again, exactly as it was. */
  readonly onRetry: (idempotencyKey: string) => void
  /** Reads the settings again, after a read failed. */
  readonly onReload: () => void
  /** Why nothing can be saved now, such as no connection to the Agent Manager. */
  readonly unavailable?: string | undefined
}

const sessionAgent = "session"
const sessionModel = "session"

const withoutModel = ({ model: _model, ...rest }: Edits): Edits => rest

const has = <K extends keyof Edits>(edits: Edits, field: K) => Object.hasOwn(edits, field)

/** What the form shows: an edit not saved yet over what the Agent Manager has. */
const shown = (settings: CheckerSettings | undefined, edits: Edits) => ({
  enabled: has(edits, "enabled") ? edits.enabled! : (settings?.enabled ?? false),
  agent: has(edits, "agent") ? (edits.agent ?? undefined) : settings?.agent,
  model: has(edits, "model") ? (edits.model ?? undefined) : settings?.model,
  rules: has(edits, "rules") ? edits.rules! : (settings?.rules ?? "")
})

/**
 * The edits once a save of `sent` is confirmed: a field that still holds what
 * was sent is saved, and no longer the engineer's change; one changed since
 * stays, for the next Save.
 */
const afterSaved = (edits: Edits, sent: Edits): Edits =>
  Object.fromEntries(
    Object.entries(edits).filter(
      ([field, value]) => !(Object.hasOwn(sent, field) && sent[field as keyof Edits] === value)
    )
  ) as Edits

/**
 * The checker (decision-review 0003, 0019): whether a read-only checker
 * session starts after each turn that writes a decision, off until the engineer turns it on; the
 * agent and model it runs on, the checked session's unless chosen; and the
 * engineer's rules for it. Save sends only the fields changed; the last saved
 * settings stay shown while a save is under way, unconfirmed or refused, with
 * Retry, which sends that save again.
 */
export function CheckerSettingsSection({
  state,
  agents: settings,
  onSave,
  onRetry,
  onReload,
  unavailable
}: CheckerSettingsProps) {
  const id = useId()
  const [stored, setEdits] = useDraft<Edits>("settings:checker", {})
  // The agent a model was chosen for, when the engineer chose one without
  // choosing the agent: the model belongs to that agent alone.
  const [modelFor, setModelFor] = useDraft<AgentKind | undefined>(
    "settings:checker:model-for",
    undefined
  )
  // The agent changed elsewhere under a model chosen for another: that model
  // edit is cleared for good, and the engineer is told to choose again.
  const [dropped, setDropped] = useDraft<{ readonly agent?: AgentKind } | undefined>(
    "settings:checker:dropped",
    undefined
  )
  const modelDropped =
    state.settings !== undefined &&
    has(stored, "model") &&
    !has(stored, "agent") &&
    modelFor !== state.settings.agent
  useEffect(() => {
    if (!modelDropped) return
    setEdits(withoutModel)
    setDropped(modelFor === undefined ? {} : { agent: modelFor })
    setModelFor(undefined)
  }, [modelDropped, modelFor, setEdits, setDropped, setModelFor])
  const edits = modelDropped ? withoutModel(stored) : stored
  const [sent, setSent] = useDraft<CheckerSettingsSave | undefined>(
    "settings:checker:sent",
    undefined
  )
  const { save, read, readError } = state
  const loaded = state.settings !== undefined
  const values = shown(state.settings, edits)
  const saving = save?.status === "saving"
  const confirmed =
    sent !== undefined &&
    save?.status === "confirmed" &&
    save.input.idempotencyKey === sent.idempotencyKey
  useEffect(() => {
    if (!confirmed || sent === undefined) return
    setEdits((before) => afterSaved(before, sent.change))
    setSent(undefined)
  }, [confirmed, sent, setEdits, setSent])
  const changed = Object.keys(edits).length > 0
  const edit = (change: Edits) => setEdits((before) => ({ ...before, ...change }))
  const submit = () => {
    if (!changed || saving || unavailable !== undefined || !loaded) return
    // A model sent without its agent says which agent it was chosen for, so
    // that the Agent Manager refuses it once the agent is another.
    const change =
      has(edits, "model") && !has(edits, "agent") && modelFor !== undefined
        ? { ...edits, expectedAgent: modelFor }
        : edits
    const input = { idempotencyKey: crypto.randomUUID(), change }
    setSent(input)
    void onSave(input).catch(() => {})
  }
  const agent = values.agent as KnownAgent | undefined
  const chosen = agent === undefined ? undefined : settings[agent]
  // The agent's own default is a choice like any other here: without one,
  // the checker takes the checked session's model.
  const models = chosen?.options?.models ?? []
  const disabled = !loaded || saving
  const agentItems = [
    { value: sessionAgent, label: "The checked session's agent" },
    ...agents.map((value) => ({ value, label: agentName(value) }))
  ]
  const modelItems = [
    { value: sessionModel, label: "The checked session's model" },
    ...models.map((model) => ({ value: model.id, label: model.name })),
    // A model the agent no longer lists stays, by its id.
    ...(values.model !== undefined && !models.some((model) => model.id === values.model)
      ? [{ value: values.model, label: values.model }]
      : [])
  ]
  const failure =
    save?.status === "failed" || save?.status === "sent-but-unconfirmed" ? save : undefined
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          Checker
        </h2>
        <p className="text-xs text-muted-foreground">
          After a turn that writes decisions, a read-only session checks them against what the agent
          did and flags what it cannot corroborate.
        </p>
      </div>
      {readError === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col items-start gap-1.5">
            <span>The checker's settings could not be read: {describeError(readError)}</span>
            <Button type="button" variant="outline" size="xs" onClick={onReload}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {!loaded && read !== "failed" ? (
        <p role="status" className="text-xs text-muted-foreground">
          Loading the checker's settings…
        </p>
      ) : null}
      <div className="flex flex-col gap-1">
        <label className="flex w-fit items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            className="size-3.5 accent-primary"
            checked={values.enabled}
            disabled={disabled}
            aria-describedby={`${id}-cost`}
            onChange={(event) => edit({ enabled: event.target.checked })}
          />
          Check turns that write decisions
        </label>
        <p id={`${id}-cost`} className="text-xs text-muted-foreground">
          Off by default. Each check is a session of its own, which uses the agent's quota as any
          session does.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label id={`${id}-agent-label`} htmlFor={`${id}-agent`}>
            Agent
          </Label>
          <Select
            value={agent ?? sessionAgent}
            disabled={disabled}
            items={agentItems}
            onValueChange={(value) => {
              const next = value === sessionAgent ? null : (value as AgentKind)
              // A model belongs to its agent: another agent starts from the session's.
              edit({ agent: next, model: null })
            }}
          >
            <SelectTrigger id={`${id}-agent`} className="w-full">
              <SelectValue>
                {(value: string) => agentItems.find((item) => item.value === value)?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-agent-label`}>
              {agentItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label id={`${id}-model-label`} htmlFor={`${id}-model`}>
            Model
          </Label>
          <Select
            value={values.model ?? sessionModel}
            disabled={disabled || agent === undefined}
            items={modelItems}
            onValueChange={(value) => {
              setModelFor(agent)
              setDropped(undefined)
              edit({ model: value === sessionModel ? null : value })
            }}
          >
            <SelectTrigger
              id={`${id}-model`}
              className="w-full"
              aria-describedby={`${id}-model-help`}
            >
              <SelectValue>
                {(value: string) => modelItems.find((item) => item.value === value)?.label ?? value}
              </SelectValue>
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-model-label`}>
              {modelItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p id={`${id}-model-help`} className="text-xs text-muted-foreground">
        {agent === undefined
          ? "The checker runs on the agent and model of the session it checks."
          : chosen?.options === undefined && chosen?.error === undefined
            ? `Asking ${agentName(agent)} for its models…`
            : `Without a model chosen: the checked session's, when it is a ${agentName(agent)} session, and ${agentName(agent)}'s default otherwise.`}
      </p>
      {dropped === undefined ? null : (
        <p role="status" className="text-xs text-amber-800 dark:text-amber-400">
          The checker's agent was changed elsewhere, so the model you chose
          {dropped.agent === undefined ? "" : ` for ${agentName(dropped.agent)}`} was dropped.
          Choose a model again.
        </p>
      )}
      {agent === undefined || chosen?.status === undefined ? null : (
        <AgentStatusWarning agent={agent} status={chosen.status} unavailable={unavailable} />
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-rules`}>Rules (optional)</Label>
        <textarea
          id={`${id}-rules`}
          maxLength={maxCheckerRulesLength}
          rows={4}
          value={values.rules}
          readOnly={disabled}
          aria-describedby={`${id}-rules-help`}
          onChange={(event) => edit({ rules: event.target.value })}
          className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        />
        <p id={`${id}-rules-help`} className="text-xs text-muted-foreground">
          In your own words: what the checker should hold the agent's decisions to.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          onClick={submit}
          disabled={!changed || saving || unavailable !== undefined || !loaded}
          focusableWhenDisabled
          aria-describedby={`${id}-saved`}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
        <p id={`${id}-saved`} role="status" className="text-xs text-muted-foreground">
          {saving
            ? null
            : unavailable !== undefined
              ? unavailable
              : // Not known to be unsaved: the alert below says so, with Retry.
                save?.status === "sent-but-unconfirmed"
                ? null
                : changed
                  ? "Not saved yet."
                  : save?.status === "confirmed"
                    ? "Saved."
                    : null}
        </p>
      </div>
      {failure === undefined ? null : (
        <Alert variant={failure.status === "failed" ? "destructive" : "default"}>
          <AlertDescription className="flex flex-col items-start gap-1.5">
            <span>
              {failure.status === "failed"
                ? `Not saved: ${describeError(failure.cause)}`
                : "No reply came from the Agent Manager, so it is not known whether it was saved."}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={unavailable !== undefined}
              focusableWhenDisabled
              title={unavailable}
              onClick={() => onRetry(failure.input.idempotencyKey)}
            >
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
    </section>
  )
}
