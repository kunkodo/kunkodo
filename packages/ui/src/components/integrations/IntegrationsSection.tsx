import type { IntegrationAction, IntegrationsState } from "@kunkodo/client"
import type { Integration, IntegrationKey } from "@kunkodo/protocol"
import { Redacted } from "effect"
import { type FormEvent, useId, useRef, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { isTagged } from "../../lib/errors.ts"
import {
  integrationStatusText,
  normaliseHost,
  providerName,
  typedIntegrationKey
} from "../../lib/forge.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"

/** A token as the section sends it: once, redacted, and never kept. */
export interface TokenInput extends IntegrationKey {
  readonly token: Redacted.Redacted<string>
}

export interface IntegrationsSectionProps {
  /** The integrations as the Coordinator last answered, and whether a read is under way. */
  readonly state: IntegrationsState
  /** The token changes under way, one per host at most. */
  readonly pending: ReadonlyArray<IntegrationAction>
  /** Sends a token; resolves with the integration the Coordinator keeps. */
  readonly onSetToken: (input: TokenInput) => Promise<{ readonly integration: Integration }>
  readonly onRemoveToken: (key: IntegrationKey) => Promise<unknown>
  /** Reads the integrations again, after a read failed. */
  readonly onReload: () => void
  /** Why nothing can be sent now: the Coordinator unreachable. */
  readonly unavailable?: string | undefined
}

const hostKey = ({ provider, host }: { readonly provider: string; readonly host: string }) =>
  JSON.stringify([provider, host])

const time = (timestamp: number) =>
  new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** How the latest token change for a host ended, in words. */
interface Outcome {
  readonly host: string
  readonly kind: "done" | "failed" | "unconfirmed"
  readonly message: string
}

const problemText = (problem: unknown, key: IntegrationKey): string => {
  const name = key.provider === "github" ? "GitHub" : key.host
  switch (problem) {
    case "refused":
      return `${name} did not accept the token. Check that it is current and has the access below.`
    case "unreachable":
      return `${name} could not be reached, so the token was not checked or kept.`
    case "unexpected":
      return `${name} answered in a way Kunkodo does not read, so the token was not kept.`
    case "rate_limited":
      return `${name} asked Kunkodo to wait before asking again. The token was not kept; try later.`
    default:
      return `The Workstream Coordinator refused the token for ${key.host}, and kept nothing.`
  }
}

/** What a failed token change says: never anything of the token itself. */
const failureOutcome = (
  cause: unknown,
  key: IntegrationKey,
  removing: boolean
): Omit<Outcome, "host"> => {
  const outcome = isTagged(cause) ? cause["outcome"] : undefined
  switch (outcome) {
    case "busy":
      return {
        kind: "failed",
        message: `A change to the token for ${key.host} is under way. Wait for it, then try again.`
      }
    case "invalid":
      return {
        kind: "failed",
        message: `Not sent: the token for ${key.host} cannot be sent as it is.`
      }
    case "rejected":
      return { kind: "failed", message: problemText(isTagged(cause) && cause["problem"], key) }
    default:
      return {
        kind: "unconfirmed",
        message: `No reply came from the Workstream Coordinator, so it is not known whether the token for ${
          key.host
        } was ${removing ? "removed" : "saved"}.`
      }
  }
}

function IntegrationItem({
  integration,
  pending,
  outcome,
  unavailable,
  onRemove
}: {
  readonly integration: Integration
  readonly pending: IntegrationAction | undefined
  readonly outcome: Outcome | undefined
  readonly unavailable: string | undefined
  readonly onRemove: () => void
}) {
  const status = integrationStatusText(integration.status, time)
  const name = providerName(integration.provider)
  return (
    <li className="flex flex-col gap-1 rounded-md border p-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-medium">{name}</span>
        <span className="font-mono text-xs">{integration.host}</span>
        <span className="text-xs text-muted-foreground">as {integration.login}</span>
        <span className="ml-auto">
          {pending === undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={unavailable !== undefined}
              focusableWhenDisabled
              title={unavailable}
              aria-label={`Remove the token for ${integration.host}`}
              onClick={onRemove}
            >
              Remove
            </Button>
          ) : (
            <span role="status" className="text-xs text-muted-foreground">
              {pending.type === "remove-token" ? "Removing…" : "Saving…"}
            </span>
          )}
        </span>
      </div>
      <p className={status.problem ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
        {status.text}
      </p>
      <p className="text-xs text-muted-foreground">
        {integration.lastPolledAt === null
          ? "Not polled yet."
          : `Last polled ${time(integration.lastPolledAt)}.`}
        {integration.rateLimitRemaining === null
          ? null
          : ` ${integration.rateLimitRemaining.toLocaleString()} requests left in its rate limit.`}
      </p>
      <OutcomeLine outcome={outcome} />
    </li>
  )
}

function OutcomeLine({ outcome }: { readonly outcome: Outcome | undefined }) {
  if (outcome === undefined) return null
  if (outcome.kind === "failed")
    return (
      <Alert variant="destructive">
        <AlertDescription>{outcome.message}</AlertDescription>
      </Alert>
    )
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {outcome.message}
    </p>
  )
}

/** What to make at each forge (events-integrations 0011). */
function TokenHelp({ id, provider }: { readonly id: string; readonly provider: string }) {
  return provider === "github" ? (
    <p id={id} className="text-xs text-muted-foreground">
      Make a fine-grained personal access token with read-only access to Contents, Issues, Pull
      requests, Commit statuses (Checks) and Metadata, for the repositories Kunkodo should read.
      Kunkodo never writes to GitHub.
    </p>
  ) : (
    <p id={id} className="text-xs text-muted-foreground">
      Make an access token in the Gitea's settings with the scopes <code>read:user</code>,{" "}
      <code>read:repository</code> and <code>read:issue</code>, all read-only. Kunkodo never writes
      to the Gitea.
    </p>
  )
}

interface FieldProblem {
  readonly field: "host" | "token"
  readonly message: string
}

/**
 * Integrations (events-integrations 0004, 0010, 0011): each host with a
 * token, the account it reads as, how its polling goes, when it last polled
 * and what is left of its rate limit; the hosts whose items wait for a token;
 * and adding a token, whose provider the host gives (github.com is GitHub,
 * any other host a Gitea). The token is read from its field when it is sent,
 * the field is cleared, and nothing keeps it: a reply that never came says it
 * is not known whether it was kept, and the list is read again.
 */
export function IntegrationsSection({
  state,
  pending,
  onSetToken,
  onRemoveToken,
  onReload,
  unavailable
}: IntegrationsSectionProps) {
  const id = useId()
  const [host, setHost] = useDraft("integrations:host", "github.com")
  const [outcomes, setOutcomes] = useDraft<Readonly<Record<string, Outcome>>>(
    "integrations:outcomes",
    {}
  )
  const [problems, setProblems] = useState<ReadonlyArray<FieldProblem>>([])
  const token = useRef<HTMLInputElement>(null)
  // The latest change sent for each host: an earlier one's reply says nothing.
  const latest = useRef(new Map<string, string>())
  const typedHost = normaliseHost(host)
  // The integration polling would name for it: one spelling of each host.
  const typedKey = typedIntegrationKey(host)
  const provider = typedKey?.provider ?? "gitea"
  const { snapshot, status } = state
  const pendingFor = (key: { readonly provider: string; readonly host: string }) =>
    pending.find((action) => hostKey(action) === hostKey(key))

  const settle = async (
    key: IntegrationKey,
    removing: boolean,
    send: () => Promise<{ readonly integration?: Integration }>
  ) => {
    const slot = hostKey(key)
    const call = crypto.randomUUID()
    latest.current.set(slot, call)
    const record = (outcome: Omit<Outcome, "host">) => {
      if (latest.current.get(slot) !== call) return
      setOutcomes((current) => ({ ...current, [slot]: { host: key.host, ...outcome } }))
    }
    setOutcomes((current) => {
      const { [slot]: _gone, ...rest } = current
      return rest
    })
    try {
      const answer = await send()
      record({
        kind: "done",
        message: removing
          ? `The token for ${key.host} was removed.`
          : `Saved. Kunkodo reads ${key.host} as ${answer.integration?.login ?? "the token's account"}.`
      })
    } catch (cause) {
      record(failureOutcome(cause, key, removing))
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (unavailable !== undefined) return
    const field = token.current
    const value = field?.value.trim() ?? ""
    const found: Array<FieldProblem> = []
    if (typedKey === undefined)
      found.push({
        field: "host",
        message:
          typedHost === ""
            ? "Enter the forge's host, such as github.com or git.example.com."
            : "That is not a host name, such as github.com or git.example.com."
      })
    if (value === "") found.push({ field: "token", message: "Paste the token." })
    else if (/\s/.test(value))
      found.push({ field: "token", message: "A token has no spaces in it. Paste it again." })
    setProblems(found)
    if (found.length > 0) return
    const key = typedKey
    if (key === undefined || pendingFor(key) !== undefined) return
    // Read once and cleared: the token lives only in the call.
    if (field) field.value = ""
    void settle(key, false, () => onSetToken({ ...key, token: Redacted.make(value) }))
  }

  const problem = (field: FieldProblem["field"]) =>
    problems.find((candidate) => candidate.field === field)
  const hostProblem = problem("host")
  const tokenProblem = problem("token")
  const adding = typedKey === undefined ? undefined : pendingFor(typedKey)
  const integrations = snapshot?.integrations ?? []
  const listed = new Set(integrations.map(hostKey))
  // An outcome for a host no longer listed, such as a token not kept.
  const loose = Object.entries(outcomes).filter(([slot]) => !listed.has(slot))

  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          Integrations
        </h2>
        <p className="text-xs text-muted-foreground">
          The Workstream Coordinator reads the pull requests, issues and commits that sessions
          follow or decisions link to, with a read-only token for each host. It keeps the token and
          never shows it again.
        </p>
      </div>
      {snapshot === undefined ? (
        status === "failed" ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-col items-start gap-1.5">
              <span>The integrations could not be read from the Workstream Coordinator.</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={unavailable !== undefined}
                focusableWhenDisabled
                title={unavailable}
                onClick={onReload}
              >
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <p role="status" className="text-xs text-muted-foreground">
            {unavailable ?? "Loading the integrations…"}
          </p>
        )
      ) : (
        <>
          {status === "loading" ? (
            <p role="status" className="text-xs text-muted-foreground">
              Reading the integrations again; this is the list as last read.
            </p>
          ) : null}
          {status === "failed" ? (
            <p role="status" className="text-xs text-destructive">
              The integrations could not be read again: this is the list as last read.{" "}
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto p-0"
                onClick={onReload}
              >
                Retry
              </Button>
            </p>
          ) : null}
          {integrations.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {status === "ready"
                ? "No host has a token yet."
                : "No host had a token at the last read."}
            </p>
          ) : (
            <ul aria-label="Hosts with a token" className="flex flex-col gap-1.5">
              {integrations.map((integration) => (
                <IntegrationItem
                  key={hostKey(integration)}
                  integration={integration}
                  pending={pendingFor(integration)}
                  outcome={outcomes[hostKey(integration)]}
                  unavailable={unavailable}
                  onRemove={() => {
                    const key = {
                      provider: integration.provider,
                      host: integration.host
                    } as IntegrationKey
                    void settle(key, true, async () => {
                      await onRemoveToken(key)
                      return {}
                    })
                  }}
                />
              ))}
            </ul>
          )}
          {snapshot.hostsWithoutToken.length === 0 ? null : (
            <div className="flex flex-col gap-1">
              <h3 className="text-xs font-medium">Waiting for a token</h3>
              <ul aria-label="Hosts waiting for a token" className="flex flex-col gap-1 text-sm">
                {snapshot.hostsWithoutToken.map((waiting) => (
                  <li key={hostKey(waiting)} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{providerName(waiting.provider)}</span>
                    <span className="font-mono text-xs">{waiting.host}</span>
                    <span className="text-xs text-muted-foreground">
                      Its followed and linked items are not read until it has a token.
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="ml-auto"
                      aria-label={`Add a token for ${waiting.host}`}
                      onClick={() => {
                        setHost(waiting.host)
                        // A token typed for another host is never sent to this one.
                        if (token.current) token.current.value = ""
                        setProblems([])
                        token.current?.focus()
                      }}
                    >
                      Add a token
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {loose.map(([slot, outcome]) => (
        <OutcomeLine key={slot} outcome={outcome} />
      ))}
      <form
        onSubmit={submit}
        aria-label="Add a token"
        className="flex flex-col gap-2 border-t pt-3"
      >
        <h3 className="text-xs font-medium">Add a token</h3>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-host`} className="text-xs font-medium">
            Host
          </label>
          <Input
            id={`${id}-host`}
            value={host}
            onChange={(event) => {
              setHost(event.target.value)
              // A token typed for another host is never sent to this one.
              if (token.current) token.current.value = ""
            }}
            aria-invalid={hostProblem !== undefined || undefined}
            aria-describedby={`${id}-provider${hostProblem === undefined ? "" : ` ${id}-host-problem`}`}
            className="max-w-sm"
            autoComplete="off"
            spellCheck={false}
          />
          <p id={`${id}-provider`} className="text-xs text-muted-foreground">
            {provider === "github"
              ? "GitHub: github.com is GitHub."
              : "A Gitea: any host but github.com is read as a Gitea."}
          </p>
          {hostProblem === undefined ? null : (
            <p id={`${id}-host-problem`} className="text-xs text-destructive">
              {hostProblem.message}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-token`} className="text-xs font-medium">
            Token
          </label>
          <Input
            id={`${id}-token`}
            ref={token}
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={tokenProblem !== undefined || undefined}
            aria-describedby={`${id}-token-help${tokenProblem === undefined ? "" : ` ${id}-token-problem`}`}
            className="max-w-sm"
          />
          <TokenHelp id={`${id}-token-help`} provider={provider} />
          {tokenProblem === undefined ? null : (
            <p id={`${id}-token-problem`} className="text-xs text-destructive">
              {tokenProblem.message}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={unavailable !== undefined || adding !== undefined}
            focusableWhenDisabled
            title={unavailable}
          >
            {adding?.type === "set-token" ? "Checking the token…" : "Save token"}
          </Button>
          {unavailable === undefined ? null : (
            <p className="text-xs text-muted-foreground">{unavailable}</p>
          )}
        </div>
      </form>
    </section>
  )
}
