import type { IntegrationAction, IntegrationsState } from "@kunkodo/client"
import {
  type ForgeWriteAccount,
  type Integration,
  type IntegrationKey,
  JiraCloudId,
  JiraEmail
} from "@kunkodo/protocol"
import { Redacted, Schema } from "effect"
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { isTagged } from "../../lib/errors.ts"
import {
  type ChosenProvider,
  hostDecidesProvider,
  integrationStatusText,
  normaliseHost,
  providerName,
  typedIntegrationKey
} from "../../lib/forge.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"

/**
 * A token as the section sends it: once, redacted, and never kept; for a Jira
 * site, with its account's email, and the site's cloudId only where the
 * engineer gave one (evidence-pointers-jira 0013), which the form for write
 * tokens does not ask for (workflows 0016).
 */
export interface TokenInput extends IntegrationKey {
  readonly token: Redacted.Redacted<string>
  readonly email?: string
  readonly cloudId?: string
}

type TokenAccount = Integration | typeof ForgeWriteAccount.Type

export interface IntegrationsSectionProps {
  readonly writes?: boolean

  /** The integrations as the Coordinator last answered, and whether a read is under way. */
  readonly state: Pick<IntegrationsState, "status"> & {
    readonly snapshot?: {
      readonly integrations: readonly TokenAccount[]
      readonly hostsWithoutToken: NonNullable<IntegrationsState["snapshot"]>["hostsWithoutToken"]
    }
  }
  /** The token changes under way, one per host at most, whatever its provider. */
  readonly pending: ReadonlyArray<IntegrationAction>
  /** Sends a token; resolves with the integration the Coordinator keeps. */
  readonly onSetToken: (input: TokenInput) => Promise<{ readonly integration: TokenAccount }>
  readonly onRemoveToken: (key: IntegrationKey) => Promise<unknown>
  /** Reads the integrations again, after a read failed. */
  readonly onReload: () => void
  /** Why nothing can be sent now: the Coordinator unreachable. */
  readonly unavailable?: string | undefined
}

const hostKey = ({ provider, host }: { readonly provider: string; readonly host: string }) =>
  JSON.stringify([provider, host])

const isEmail = Schema.is(JiraEmail)
const isCloudId = Schema.is(JiraCloudId)

const time = (timestamp: number) =>
  new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** How the latest token change for a host ended, in words: one per host, whatever its provider. */
interface Outcome {
  readonly host: string
  readonly kind: "done" | "failed" | "unconfirmed"
  readonly message: string
}

const problemText = (problem: unknown, key: IntegrationKey, service: string): string => {
  const name = key.provider === "github" ? "GitHub" : key.host
  switch (problem) {
    case "refused":
      return key.provider === "jira"
        ? `${name} did not accept the token with that email. Check that the email is the token's account's, and that the token is current and has the scopes below.`
        : `${name} did not accept the token. Check that it is current and has the access below.`
    case "cloud_id_needed":
      return `Kunkodo could not read the cloudId of ${key.host}, so the token was not checked or kept. Give the site's cloudId below, paste the token again, and save.`
    case "cloud_id_unverified":
      return `${key.host} did not confirm which Jira site it is, so the token could have written to another site. It was not kept. Check the host, then try again.`
    case "other_provider":
      return `${key.host} already has a token as another kind of host. Remove that token first to use it as ${
        key.provider === "jira" ? "a Jira site" : `a ${providerName(key.provider)}`
      }. Nothing was kept.`
    case "unreachable":
      return `${name} could not be reached, so the token was not checked or kept.`
    case "unexpected":
      return `${name} answered in a way Kunkodo does not read, so the token was not kept.`
    case "rate_limited":
      return `${name} asked Kunkodo to wait before asking again. The token was not kept; try later.`
    default:
      return `The ${service} refused the token for ${key.host}, and kept nothing.`
  }
}

/** What a failed token change says: never anything of the token itself. */
const failureOutcome = (
  cause: unknown,
  key: IntegrationKey,
  removing: boolean,
  service: string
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
      return {
        kind: "failed",
        message: problemText(isTagged(cause) && cause["problem"], key, service)
      }
    default:
      return {
        kind: "unconfirmed",
        message: `No reply came from the ${service}, so it is not known whether the token for ${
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
  readonly integration: TokenAccount
  readonly pending: IntegrationAction | undefined
  readonly outcome: Outcome | undefined
  readonly unavailable: string | undefined
  readonly onRemove: () => void
}) {
  const status =
    "status" in integration ? integrationStatusText(integration.status, time) : undefined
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
              aria-label={`Remove the ${"status" in integration ? "" : "write "}token for ${integration.host}`}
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
      {status && "status" in integration && (
        <>
          <p
            className={
              status.problem ? "text-xs text-destructive" : "text-xs text-muted-foreground"
            }
          >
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
        </>
      )}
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

/** What to make at each forge (events-integrations 0011) and at a Jira site (0014). */
function TokenHelp({
  id,
  provider,
  writes
}: {
  readonly id: string
  readonly provider: string
  readonly writes: boolean
}) {
  if (writes)
    return (
      <p id={id} className="text-xs text-muted-foreground">
        {provider === "jira" ? (
          <>
            Make a scoped API token with <code>write:jira-work</code>, <code>read:jira-work</code>{" "}
            and <code>read:jira-user</code>.
          </>
        ) : provider === "github" ? (
          <>
            Make a fine-grained token with Issues and Pull requests read and write access for the
            repositories the workflow can write to.
          </>
        ) : (
          <>
            Make an access token with <code>write:issue</code> and <code>read:user</code>.
          </>
        )}
      </p>
    )

  if (provider === "jira")
    return (
      <p id={id} className="text-xs text-muted-foreground">
        Make a scoped API token for your Atlassian account, at id.atlassian.com under Security, with
        the scopes <code>read:jira-work</code> and <code>read:jira-user</code>, for this site. The
        Coordinator’s token is read-only. Workflows write with this Agent Manager’s own write token.
      </p>
    )
  return provider === "github" ? (
    <p id={id} className="text-xs text-muted-foreground">
      Make a fine-grained personal access token with read-only access to Contents, Issues, Pull
      requests, Commit statuses (Checks) and Metadata, for the repositories Kunkodo should read. The
      Coordinator’s token is read-only. Workflows write with this Agent Manager’s own write token.
    </p>
  ) : (
    <p id={id} className="text-xs text-muted-foreground">
      Make an access token in the Gitea's settings with the scopes <code>read:user</code>,{" "}
      <code>read:repository</code> and <code>read:issue</code>, all read-only. The Coordinator’s
      token is read-only. Workflows write with this Agent Manager’s own write token.
    </p>
  )
}

interface FieldProblem {
  readonly field: "host" | "token" | "email" | "cloudId"
  readonly message: string
}

/**
 * Integrations (events-integrations 0004, 0010, 0011): each host with a
 * token, the account it reads as, how its polling goes, when it last polled
 * and what is left of its rate limit; the hosts whose items wait for a token;
 * and adding a token, whose provider the host gives (github.com is GitHub, a
 * host under atlassian.net a Jira site) or the engineer chooses for any other
 * host (a Gitea or a Jira site, evidence-pointers-jira 0013). The token is
 * read from its field when it is sent, the field is cleared, and nothing
 * keeps it: a reply that never came says it is not known whether it was
 * kept, and the list is read again. A Jira site's email goes with its token,
 * and is cleared once it is saved; its cloudId is sent only when given. One
 * change at a time for a host, whatever its provider.
 */
export function IntegrationsSection({
  writes = false,
  state,
  pending,
  onSetToken,
  onRemoveToken,
  onReload,
  unavailable
}: IntegrationsSectionProps) {
  const id = useId()
  const service = writes ? "Agent Manager" : "Workstream Coordinator"
  const draft = writes ? "write-tokens" : "integrations"
  const [host, setHost] = useDraft(`${draft}:host`, "github.com")
  // What the engineer chose a host to be, for that host as Kunkodo spells it:
  // by a choice, or pinned once they started typing its credentials, so that
  // a list read again meanwhile never changes it.
  const [chosen, setChosen] = useDraft<
    { readonly host: string; readonly provider: ChosenProvider } | undefined
  >(`${draft}:provider`, undefined)
  const [outcomes, setOutcomes] = useDraft<Readonly<Record<string, Outcome>>>(
    `${draft}:outcomes`,
    {}
  )
  // The credentials typed: this form's own, never the app's drafts, so that
  // they go with the form, and with any change of host or provider (0016).
  const [credentials, setCredentials] = useState<{
    readonly key: string
    readonly cloudId: string
    readonly problems: ReadonlyArray<FieldProblem>
  }>({ key: "", cloudId: "", problems: [] })
  const token = useRef<HTMLInputElement>(null)
  // Whether this form is still the one on the page: a reply after it went
  // changes nothing in a later one.
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // The token field takes the keyboard once it is there, after "Add a token".
  const focusToken = useRef(false)
  useLayoutEffect(() => {
    if (!focusToken.current) return
    focusToken.current = false
    token.current?.focus()
  })
  // The account's email, as uncontrolled as the token: it goes with the
  // token, and is cleared once it is saved.
  const email = useRef<HTMLInputElement>(null)
  const cloudIdField = useRef<HTMLInputElement>(null)
  // The latest change sent for each host: an earlier one's reply says nothing.
  const latest = useRef(new Map<string, string>())
  const typedHost = normaliseHost(host)
  const { snapshot, status } = state
  // The host as Kunkodo spells it, whatever the provider: `jira.example.com:443`
  // is `jira.example.com`.
  const canonicalHost = typedIntegrationKey(host, "gitea")?.host ?? typedHost
  // A host the host itself does not name a provider for is what the engineer
  // chose, else what it is listed as already, else a Gitea.
  const listedAs = snapshot?.integrations.find((row) => row.host === canonicalHost)?.provider
  const choice: ChosenProvider =
    chosen?.host === canonicalHost ? chosen.provider : listedAs === "jira" ? "jira" : "gitea"
  const choosing = typedHost !== "" && !hostDecidesProvider(host)
  // The integration polling would name for it: one spelling of each host.
  const typedKey = typedIntegrationKey(host, choice)
  const provider = typedKey?.provider ?? choice
  const jira = provider === "jira"
  // The form's draft is for one host as one provider: another starts afresh,
  // with no email, cloudId, token or problem of the last (0016).
  const draftKey = JSON.stringify([provider, canonicalHost])
  // Another host or provider drops what was typed for the last, for good.
  if (credentials.key !== draftKey) setCredentials({ key: draftKey, cloudId: "", problems: [] })
  const cloudId = credentials.key === draftKey ? credentials.cloudId : ""
  const problems = credentials.key === draftKey ? credentials.problems : []
  const setProblems = (list: ReadonlyArray<FieldProblem>) =>
    setCredentials((before) => ({ ...before, key: draftKey, problems: list }))
  // Every edit of the draft counts, so that an answer to what was sent
  // changes the form only while it still holds exactly what was sent.
  const revision = useRef(0)
  const draftAt = useRef(draftKey)
  // After each render: a draft for another host or provider is a change too.
  useLayoutEffect(() => {
    if (draftAt.current === draftKey) return
    draftAt.current = draftKey
    revision.current += 1
  })
  const edited = () => {
    revision.current += 1
  }
  // Typing credentials pins what the host is, as it is now.
  const typing = () => {
    edited()
    if (choosing && chosen?.host !== canonicalHost)
      setChosen({ host: canonicalHost, provider: choice })
  }
  // One change at a time for a host, whatever the provider (0015).
  const pendingFor = (key: { readonly host: string }) =>
    pending.find((action) => action.host === key.host)

  const settle = async (
    key: IntegrationKey,
    removing: boolean,
    send: () => Promise<{ readonly integration?: TokenAccount }>,
    submitted?: { readonly key: string; readonly revision: number }
  ) => {
    // The form is changed by the answer only while it holds what was sent;
    // otherwise the answer is the host's row's alone.
    const unchanged = () =>
      submitted !== undefined &&
      mounted.current &&
      draftAt.current === submitted.key &&
      revision.current === submitted.revision
    const slot = key.host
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
          : `Saved. Kunkodo ${writes ? "writes to" : "reads"} ${key.host} as ${answer.integration?.login ?? "the token's account"}.`
      })
      // Kept by the Coordinator, never shown again: the email goes, and the cloudId with it.
      if (!removing && key.provider === "jira" && unchanged()) {
        if (email.current) email.current.value = ""
        setCredentials((before) =>
          before.key === submitted!.key ? { ...before, cloudId: "" } : before
        )
      }
    } catch (cause) {
      record(failureOutcome(cause, key, removing, service))
      // A cloudId Jira's site would not give is asked for where it is typed.
      if (isTagged(cause) && cause["problem"] === "cloud_id_needed" && unchanged()) {
        setCredentials((before) => ({
          ...before,
          problems: [
            {
              field: "cloudId",
              message: `Give the cloudId of ${key.host}: Kunkodo could not read it from the site.`
            }
          ]
        }))
        cloudIdField.current?.focus()
      }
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
    const typedEmail = email.current?.value.trim() ?? ""
    const typedCloudId = cloudId.trim()
    if (typedKey?.provider === "jira") {
      if (typedEmail === "")
        found.push({ field: "email", message: "Enter the email of the token's Atlassian account." })
      else if (!isEmail(typedEmail))
        found.push({ field: "email", message: "That is not an email address." })
      if (typedCloudId !== "" && !isCloudId(typedCloudId))
        found.push({
          field: "cloudId",
          message:
            "A cloudId has only letters, digits and hyphens, such as the one tenant_info gives."
        })
    }
    setProblems(found)
    if (found.length > 0) return
    const key = typedKey
    if (key === undefined || pendingFor(key) !== undefined) return
    // Read once and cleared: the token lives only in the call.
    if (field) field.value = ""
    const sent = { key: draftKey, revision: revision.current }
    // Only what this host takes, and a cloudId only where one was given.
    const input: TokenInput =
      key.provider === "jira"
        ? {
            ...key,
            token: Redacted.make(value),
            email: typedEmail,
            ...(typedCloudId === "" ? {} : { cloudId: typedCloudId })
          }
        : { ...key, token: Redacted.make(value) }
    void settle(key, false, () => onSetToken(input), sent)
  }

  const problem = (field: FieldProblem["field"]) =>
    problems.find((candidate) => candidate.field === field)
  const hostProblem = problem("host")
  const tokenProblem = problem("token")
  const emailProblem = problem("email")
  const cloudIdProblem = problem("cloudId")
  const adding = typedKey === undefined ? undefined : pendingFor(typedKey)
  const integrations = snapshot?.integrations ?? []
  const listed = new Set(integrations.map((row) => row.host))
  // An outcome for a host no longer listed, such as a token not kept.
  const loose = Object.entries(outcomes).filter(([slot]) => !listed.has(slot))

  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          {writes ? "Workflow write tokens" : "Integrations"}
        </h2>
        <p className="text-xs text-muted-foreground">
          {writes
            ? "Workflows use this Agent Manager’s write tokens to act as you. Save a write token for each host where your workflows will write."
            : "The Workstream Coordinator reads the pull requests, issues and commits that sessions follow or decisions link to, and Jira issues, with a read-only token for each host or Jira site. It keeps the token, and a Jira site’s email, and never shows them again."}
        </p>
      </div>
      {snapshot === undefined ? (
        status === "failed" ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-col items-start gap-1.5">
              <span>
                {writes ? "The write tokens" : "The integrations"} could not be read from the{" "}
                {service}.
              </span>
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
            {unavailable ?? (writes ? "Loading write tokens…" : "Loading the integrations…")}
          </p>
        )
      ) : (
        <>
          {status === "loading" ? (
            <p role="status" className="text-xs text-muted-foreground">
              {writes ? "Reading write tokens again" : "Reading the integrations again"}; this is
              the list as last read.
            </p>
          ) : null}
          {status === "failed" ? (
            <p role="status" className="text-xs text-destructive">
              {writes ? "The write tokens" : "The integrations"} could not be read again: this is
              the list as last read.{" "}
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
            <ul
              aria-label={writes ? "Hosts with a write token" : "Hosts with a token"}
              className="flex flex-col gap-1.5"
            >
              {integrations.map((integration) => (
                <IntegrationItem
                  key={hostKey(integration)}
                  integration={integration}
                  pending={pendingFor(integration)}
                  outcome={outcomes[integration.host]}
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
                        edited()
                        setChosen(
                          waiting.provider === "jira"
                            ? { host: waiting.host, provider: "jira" }
                            : waiting.provider === "gitea"
                              ? { host: waiting.host, provider: "gitea" }
                              : undefined
                        )
                        // A token typed for another host is never sent to this one.
                        if (token.current) token.current.value = ""
                        setProblems([])
                        focusToken.current = true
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
        noValidate
        aria-label={writes ? "Add a write token" : "Add a token"}
        className="flex flex-col gap-2 border-t pt-3"
      >
        <h3 className="text-xs font-medium">{writes ? "Add a write token" : "Add a token"}</h3>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-host`} className="text-xs font-medium">
            Host
          </label>
          <Input
            id={`${id}-host`}
            value={host}
            onChange={(event) => {
              setHost(event.target.value)
              edited()
              // A token typed for another host is never sent to this one, and
              // what this host is starts from what it is listed as.
              if (token.current) token.current.value = ""
              const next = typedIntegrationKey(event.target.value, "gitea")?.host
              if (next !== canonicalHost) setChosen(undefined)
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
              : choosing
                ? jira
                  ? writes
                    ? "Workflows can write to issues on this Jira Cloud site."
                    : "A Jira Cloud site at its own address: its issues are read as Jira's."
                  : writes
                    ? "Workflows can write to pull requests and issues on this Gitea."
                    : "A Gitea: its pull requests, issues and commits are read as a Gitea's."
                : jira
                  ? "A Jira Cloud site: a host under atlassian.net is Jira's."
                  : "Enter a host: github.com is GitHub, a host under atlassian.net a Jira site, and you choose for any other."}
          </p>
          {hostProblem === undefined ? null : (
            <p id={`${id}-host-problem`} className="text-xs text-destructive">
              {hostProblem.message}
            </p>
          )}
        </div>
        {choosing ? (
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-xs font-medium">What {typedHost} is</legend>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
              {(["gitea", "jira"] as const).map((option) => (
                <label key={option} className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name={`${id}-provider-choice`}
                    checked={choice === option}
                    onChange={() => {
                      edited()
                      setChosen({ host: canonicalHost, provider: option })
                      // A token typed for one kind of host is never sent as another's.
                      if (token.current) token.current.value = ""
                      setProblems([])
                    }}
                    className="size-3.5 accent-primary"
                  />
                  {option === "jira" ? "A Jira site" : "A Gitea"}
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
        {jira ? (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-email`} className="text-xs font-medium">
                Email
              </label>
              <Input
                // Another draft's email is never this one's.
                key={draftKey}
                id={`${id}-email`}
                ref={email}
                onInput={typing}
                type="email"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={emailProblem !== undefined || undefined}
                aria-describedby={`${id}-email-help${emailProblem === undefined ? "" : ` ${id}-email-problem`}`}
                className="max-w-sm"
              />
              <p id={`${id}-email-help`} className="text-xs text-muted-foreground">
                The email of the Atlassian account the token is for: Jira takes the two together.
              </p>
              {emailProblem === undefined ? null : (
                <p id={`${id}-email-problem`} className="text-xs text-destructive">
                  {emailProblem.message}
                </p>
              )}
            </div>
            {/* A write token's cloudId is only ever the one the site gives (workflows 0016). */}
            {writes ? null : (
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-cloud-id`} className="text-xs font-medium">
                  cloudId (optional)
                </label>
                <Input
                  id={`${id}-cloud-id`}
                  ref={cloudIdField}
                  value={cloudId}
                  onChange={(event) => {
                    typing()
                    const value = event.target.value
                    setCredentials((before) => ({ ...before, key: draftKey, cloudId: value }))
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={cloudIdProblem !== undefined || undefined}
                  aria-describedby={`${id}-cloud-id-help${cloudIdProblem === undefined ? "" : ` ${id}-cloud-id-problem`}`}
                  className="max-w-sm font-mono"
                />
                <p id={`${id}-cloud-id-help`} className="text-xs text-muted-foreground">
                  Kunkodo reads it from the site. Give it only if the site does not say it: it is
                  the id in <code>https://{typedHost || "your-site"}/_edge/tenant_info</code>.
                </p>
                {cloudIdProblem === undefined ? null : (
                  <p id={`${id}-cloud-id-problem`} className="text-xs text-destructive">
                    {cloudIdProblem.message}
                  </p>
                )}
              </div>
            )}
          </>
        ) : null}
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-token`} className="text-xs font-medium">
            {jira ? "API token" : "Token"}
          </label>
          <Input
            // Another draft's token is never this one's.
            key={draftKey}
            id={`${id}-token`}
            ref={token}
            onInput={typing}
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={tokenProblem !== undefined || undefined}
            aria-describedby={`${id}-token-help${tokenProblem === undefined ? "" : ` ${id}-token-problem`}`}
            className="max-w-sm"
          />
          <TokenHelp id={`${id}-token-help`} provider={provider} writes={writes} />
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
