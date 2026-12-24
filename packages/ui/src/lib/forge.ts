import {
  type AgentEvent,
  anyJiraSite,
  type ForgeItemRef,
  integrationKeyOfHost,
  type IntegrationKey,
  type IntegrationStatus
} from "@kunkodo/protocol"
import { forgeItemName, linkKindLabel } from "./links.ts"

// How the app names forge items, their state and checks, their authors'
// trust and the integrations that read them (events-integrations 0004, 0005,
// 0010). A value a later Coordinator adds is shown as unknown, by its name,
// never as one this version knows.

/** A provider's name, or a later one's by its own. */
export const providerName = (provider: string): string =>
  provider === "github"
    ? "GitHub"
    : provider === "gitea"
      ? "Gitea"
      : provider === "jira"
        ? "Jira"
        : provider

/**
 * A host as the engineer typed it: trimmed and in lower case, with a scheme,
 * path or final slash pasted with it dropped.
 */
export const normaliseHost = (typed: string): string => {
  const trimmed = typed.trim().toLowerCase()
  const withoutScheme = trimmed.replace(/^https?:\/\//, "")
  return withoutScheme.replace(/\/.*$/, "")
}

/** What the engineer can choose a host to be, where the host does not say. */
export type ChosenProvider = "gitea" | "jira"

/**
 * The integration a typed host names, as polling names the one that reads an
 * item there (`integrationKeyOfHost`): github.com, `www.github.com` and
 * `github.com:443` are GitHub at github.com, a host under atlassian.net a
 * Jira site, and any other host what the engineer chose it to be, a Gitea or
 * a Jira site (evidence-pointers-jira 0013), with a port only when it is not
 * HTTPS's. None when it is not a host.
 */
export const typedIntegrationKey = (
  typed: string,
  chosen: ChosenProvider = "gitea"
): IntegrationKey | undefined =>
  integrationKeyOfHost(normaliseHost(typed), chosen === "jira" ? anyJiraSite : undefined)

/** Whether a typed host is a provider's own, so that the engineer chooses nothing. */
export const hostDecidesProvider = (typed: string): boolean =>
  typedIntegrationKey(typed, "gitea")?.provider !== "gitea"

/** A forge item's or link's state in words: open, closed or merged; a later one by its name. */
export const itemStateLabel = (state: string): string => {
  switch (state) {
    case "open":
      return "Open"
    case "closed":
      return "Closed"
    case "merged":
      return "Merged"
    default:
      return `State: ${state}`
  }
}

/**
 * A Jira issue's state: its status's own name, such as `In Review`, and open
 * or closed by the status's category (evidence-pointers-jira 0013).
 */
export const statusNameLabel = (status: string): string => `Status: ${status}`

/** The combined checks in words; a state a later version adds by its name. */
export const checksLabel = (checks: string): string => {
  switch (checks) {
    case "success":
      return "Checks passed"
    case "failure":
      return "Checks failed"
    case "error":
      return "Checks errored"
    case "pending":
      return "Checks running"
    default:
      return `Checks: ${checks}`
  }
}

export type TrustTone = "engineer" | "vouched" | "unvouched" | "unknown"

/**
 * How far the forge vouches for an author, in words, and how it is marked.
 * A level this version does not know is unknown, and weighed as unvouched
 * is: never as trusted.
 */
export const trustText = (trust: string): { readonly label: string; readonly tone: TrustTone } => {
  switch (trust) {
    case "engineer":
      // The account of the Coordinator's own token, where no member is named:
      // on a team, it need not be the reader's.
      return { label: "Integration account", tone: "engineer" }
    case "vouched":
      return { label: "Vouched for", tone: "vouched" }
    case "unvouched":
      return { label: "Not vouched for", tone: "unvouched" }
    default:
      return { label: `Trust unknown (${trust})`, tone: "unknown" }
  }
}

/** Whether a tone is marked as a warning: unvouched, or a level not known. */
export const trustWarns = (tone: TrustTone): boolean => tone === "unvouched" || tone === "unknown"

/** A forge item's name where its title is not known: `owner/repo#12`, or its kind and address. */
export const itemAddressName = (item: ForgeItemRef): string =>
  item.forge.number !== undefined || item.forge.sha !== undefined
    ? forgeItemName(item.forge)
    : `${linkKindLabel(item.kind)} ${item.url}`

export type ForgeEvent = Extract<
  AgentEvent,
  {
    type:
      | "forge_state_changed"
      | "forge_comment_added"
      | "forge_commits_pushed"
      | "forge_checks_changed"
  }
>

export const isForgeEvent = (event: AgentEvent): event is ForgeEvent =>
  event.type === "forge_state_changed" ||
  event.type === "forge_comment_added" ||
  event.type === "forge_commits_pushed" ||
  event.type === "forge_checks_changed"

const stateChange = (state: string): string => {
  switch (state) {
    case "open":
      return "Reopened"
    case "closed":
      return "Closed"
    case "merged":
      return "Merged"
    default:
      return `Now ${state}`
  }
}

/** What happened at the forge, as the event card's heading says it. */
export const forgeEventTitle = (event: ForgeEvent): string => {
  switch (event.type) {
    case "forge_state_changed":
      return event.status === undefined
        ? `${linkKindLabel(event.item.kind)} ${stateChange(event.state).toLowerCase()}`
        : `${linkKindLabel(event.item.kind)} moved to ${event.status}`
    case "forge_comment_added":
      return "New comment"
    case "forge_commits_pushed":
      return "New commits"
    case "forge_checks_changed":
      return checksLabel(event.checks)
  }
}

const checksPhrase = (checks: string): string => {
  switch (checks) {
    case "success":
      return "passed its checks"
    case "failure":
      return "failed its checks"
    case "error":
      return "has checks that errored"
    case "pending":
      return "has checks running"
    default:
      return `has checks in a state this version does not know (${checks})`
  }
}

/** The change, after the item's name: "owner/repo#12 was merged". */
export const forgeChange = (event: ForgeEvent): string => {
  switch (event.type) {
    case "forge_state_changed":
      // A Jira issue's status changes within a category too: its name says what.
      if (event.status !== undefined)
        return `moved to ${event.status}, ${
          event.state === "open"
            ? "which is open"
            : event.state === "closed"
              ? "which is closed"
              : `in a state this version does not know (${event.state})`
        }`
      switch (event.state) {
        case "open":
          return "was reopened"
        case "closed":
          return "was closed"
        case "merged":
          return "was merged"
        default:
          return `is now in a state this version does not know (${event.state})`
      }
    case "forge_comment_added":
      return "has a new comment"
    case "forge_commits_pushed":
      return `has new commits: its head is now ${event.headSha.slice(0, 7)}`
    case "forge_checks_changed":
      return `${checksPhrase(event.checks)}${
        event.headSha === undefined ? "" : ` on ${event.headSha.slice(0, 7)}`
      }`
  }
}

/** An integration's status in words: polling normally, failing and why, or rate limited until when. */
export const integrationStatusText = (
  status: IntegrationStatus,
  time: (timestamp: number) => string
): { readonly text: string; readonly problem: boolean } => {
  switch (status.type) {
    case "ok":
      return { text: "Polling normally.", problem: false }
    case "failing":
      // A site reading again, a few a round, items that failed before
      // (evidence-pointers-jira 0013), as the Coordinator marks it: polling
      // goes on, so it is no failure. Said in the Coordinator's words.
      return status.catchingUp === undefined
        ? { text: `Failing: ${status.reason}`, problem: true }
        : {
            text: /[.!?]$/.test(status.reason) ? status.reason : `${status.reason}.`,
            problem: false
          }
    case "rate_limited":
      return { text: `Rate limited until ${time(status.until)}.`, problem: true }
    case "unknown":
      return { text: `Status not known to this version (${status.raw.type}).`, problem: true }
  }
}
