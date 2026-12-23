// What a link's target says it is, read from the text alone: nothing is
// fetched (workstream-coordinator-core 0001, 0026). Pure, so that the
// Coordinator, the Agent Manager and the page all read a target the same way.

/** The kinds of link this version knows. A later one may add others. */
export const knownLinkKinds = [
  "url",
  "path",
  "workstream",
  "entry",
  "pull-request",
  "issue",
  "commit"
] as const

/** The kinds that name an item at a forge, and carry what it is (`ForgeItem`). */
export const forgeLinkKinds = ["pull-request", "issue", "commit"] as const
export type ForgeLinkKind = (typeof forgeLinkKinds)[number]

const forgeKinds = new Set<string>(forgeLinkKinds)

export const isForgeLinkKind = (kind: string): kind is ForgeLinkKind => forgeKinds.has(kind)

/**
 * A forge item, as read from its address. A Jira issue is its project's key
 * as `repo` and its number: `KEY-12` is `{ repo: "KEY", number: 12 }`
 * (evidence-pointers-jira 0013).
 */
export type RecognisedForgeItem =
  | { readonly provider: string; readonly repo: string; readonly number: number }
  | { readonly provider: string; readonly repo: string; readonly sha: string }

export type RecognisedLink =
  | { readonly kind: "url" | "path" }
  | { readonly kind: ForgeLinkKind; readonly forge: RecognisedForgeItem }

// What an address looks like before it is parsed: `http://` or `https://`
// and the start of a host.
const webAddressStart = /^https?:\/\/[^\s/?#]/i

/**
 * The address as a browser reads it (the WHATWG URL standard): an `http:` or
 * `https:` URL with a host, or none.
 */
const parseWebAddress = (target: string): URL | undefined => {
  if (!webAddressStart.test(target) || !URL.canParse(target)) return undefined
  const url = new URL(target)
  return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== ""
    ? url
    : undefined
}

/** An `http:` or `https:` address that parses, with a host: what the app opens in a browser. */
export const isWebAddress = (target: string): boolean => parseWebAddress(target) !== undefined

// The authority as written: everything up to the path, query or fragment. A
// backslash ends it too, for a browser.
const writtenAuthority = /^https?:\/\/([^/?#\\]*)/i
// A host name, an IPv4 address or a bracketed IPv6 address, and a port.
const plainAuthority =
  /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?)(?::[0-9]{1,5})?$/i
const defaultPorts = new Map([
  ["http:", ":80"],
  ["https:", ":443"]
])

/**
 * The host and port a forge item's address names, when it says so plainly:
 * no user name or password, no percent-encoding, no backslash, and nothing a
 * parser would rewrite but the case and a default port. Otherwise what the
 * text seems to name and what a browser opens could differ.
 */
const forgeHost = (target: string, url: URL): string | undefined => {
  const raw = writtenAuthority.exec(target)?.[1]
  if (raw === undefined || !plainAuthority.test(raw)) return undefined
  const port = defaultPorts.get(url.protocol) ?? ""
  const written = raw.toLowerCase()
  const expected = port !== "" && written.endsWith(port) ? written.slice(0, -port.length) : written
  if (url.host !== expected) return undefined
  // A fully qualified name, `github.com.`, is the same host.
  return url.host.replace(/\.(?=:|$)/, "")
}

/** The most UTF-16 code units in a forge repository's `owner/name`. */
export const maxForgeRepoLength = 200

const segment = /^[A-Za-z0-9._-]+$/
const itemNumber = /^[1-9][0-9]*$/
const commitSha = /^[0-9a-f]{7,64}$/i

/** GitHub is github.com; a Gitea is any other host, but a Jira site. */
export const githubHost = "github.com"

/**
 * The hosts the engineer added as Jira sites, as `integrationKeyOfHost`
 * spells them (evidence-pointers-jira 0013, 0014). Only the Coordinator knows
 * them, from its tokens: a client or the Agent Manager that does not give
 * them recognises Jira at `*.atlassian.net` alone.
 */
export interface JiraSites {
  has(host: string): boolean
}

/** No site added: Jira only at `*.atlassian.net`. */
export const noJiraSites: JiraSites = new Set<string>()

/**
 * Every host but GitHub's taken for a Jira site: what an address could be at
 * a Coordinator whose sites are not known here. Only for checking that an
 * address may be an item's, never for reading which.
 */
export const anyJiraSite: JiraSites = { has: () => true }

// A Jira Cloud site's own host: a name under atlassian.net, with no port.
const atlassianSite =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.atlassian\.net$/

/** Whether the host, as Kunkodo spells it, is a Jira Cloud site's at atlassian.net. */
export const isAtlassianSite = (host: string) => atlassianSite.test(host)

/** The most characters in a forge's host, with its port (`ForgeHost`). */
export const maxForgeHostLength = 260

/** The providers an integration can be with. */
export type IntegrationProvider = "github" | "gitea" | "jira"

/**
 * The forge at a host, and the host in the one spelling Kunkodo keeps for it:
 * lower case, no final dot, and a port only when it is not HTTPS's, since a
 * forge's API is read over HTTPS. `www.github.com` is GitHub at github.com;
 * a host under atlassian.net, or one of `sites`, is a Jira site; any other
 * host is a Gitea. Both a forge item's address and a host the engineer types
 * are read through it, so that they name one integration. None when it is
 * not a plain host, its port is out of range or it is too long to keep.
 */
export const integrationKeyOfHost = (
  authority: string,
  sites: JiraSites = noJiraSites
): { readonly provider: IntegrationProvider; readonly host: string } | undefined => {
  if (!plainAuthority.test(authority)) return undefined
  const url = parseWebAddress(`https://${authority}/`)
  if (url === undefined || url.port === "0") return undefined
  // Nothing rewritten but the case and HTTPS's port, as for an item's host.
  if (url.host !== authority.toLowerCase().replace(/:443$/, "")) return undefined
  const plain = url.host.replace(/\.(?=:|$)/, "")
  const host = plain === "www.github.com" ? githubHost : plain
  if (host.length > maxForgeHostLength) return undefined
  const provider =
    host === githubHost ? "github" : isAtlassianSite(host) || sites.has(host) ? "jira" : "gitea"
  return { provider, host }
}

// A Jira issue's key, `KEY-12`, in any case: Jira opens `/browse/key-12` too.
const jiraIssueKey = /^([A-Za-z][A-Za-z0-9_]*)-([1-9][0-9]*)$/

/** The project's key, upper case, and the number of a Jira issue key; none if it is not one. */
export const readJiraIssueKey = (
  text: string
): { readonly project: string; readonly number: number } | undefined => {
  const found = jiraIssueKey.exec(text)
  if (found === null) return undefined
  const project = found[1]!.toUpperCase()
  const number = Number(found[2])
  return project.length <= maxForgeRepoLength && Number.isSafeInteger(number)
    ? { project, number }
    : undefined
}

/**
 * The issue key a Jira site's address names (evidence-pointers-jira 0014):
 * `/browse/KEY-1`; a project's issue view,
 * `/jira/software/projects/KEY/issues/KEY-1` (and `software/c`, `core`);
 * or, on any page, `?selectedIssue=KEY-1`, as a board names the issue it
 * opens. The path is read first.
 */
const jiraIssueAt = (url: URL) => {
  const parts = url.pathname.split("/").slice(1)
  if (parts[0] === "browse" && parts[1] !== undefined) return readJiraIssueKey(parts[1])
  if (parts[0] === "jira" && (parts[1] === "software" || parts[1] === "core")) {
    const rest = parts[2] === "c" ? parts.slice(3) : parts.slice(2)
    if (rest[0] === "projects" && rest[2] === "issues" && rest[3] !== undefined)
      return readJiraIssueKey(rest[3])
  }
  const selected = url.searchParams.getAll("selectedIssue")
  return selected.length === 1 ? readJiraIssueKey(selected[0]!) : undefined
}

/**
 * A Jira issue's address by its parts alone: always HTTPS, as a Jira Cloud
 * site is read, at the site's host as `integrationKeyOfHost` spells it, and
 * `/browse/KEY-1`. An `http:` address of the issue names the same item.
 */
export const jiraIssueAddress = (host: string, project: string, number: number) =>
  `https://${host}/browse/${project}-${number}`

// The path segment after `owner/repo` that names each kind of item. Maps, so
// that no name an object inherits, such as `constructor`, is found.
const githubItems = new Map<string, ForgeLinkKind>([
  ["pull", "pull-request"],
  ["issues", "issue"],
  ["commit", "commit"]
])
const giteaItems = new Map<string, ForgeLinkKind>([
  ["pulls", "pull-request"],
  ["issues", "issue"],
  ["commit", "commit"]
])

/**
 * The forge item at the address a browser opens for `target`: the path as
 * the URL standard normalises it (dot segments resolved, an encoded slash
 * left in its segment), at a host written plainly. The query and the
 * fragment are allowed and ignored; so is anything after the item, such as
 * a pull request's `files`.
 */
const forgeItemAt = (
  target: string,
  sites: JiraSites = noJiraSites
):
  | {
      readonly kind: ForgeLinkKind
      readonly forge: RecognisedForgeItem
      readonly url: string
    }
  | undefined => {
  if (/\s/.test(target)) return undefined
  const url = parseWebAddress(target)
  if (url === undefined) return undefined
  const host = forgeHost(target, url)
  if (host === undefined) return undefined
  // Only an item that an integration can read: one at a host it can name.
  const integration = integrationKeyOfHost(host, sites)
  if (integration === undefined) return undefined
  if (integration.provider === "jira") {
    const issue = jiraIssueAt(url)
    if (issue === undefined) return undefined
    return {
      kind: "issue",
      forge: { provider: "jira", repo: issue.project, number: issue.number },
      url: jiraIssueAddress(integration.host, issue.project, issue.number)
    }
  }
  const [owner, repo, item, id] = url.pathname.split("/").slice(1)
  if (owner === undefined || repo === undefined || item === undefined || id === undefined)
    return undefined
  if (!segment.test(owner) || !segment.test(repo)) return undefined
  const github = integration.provider === "github"
  const kind = (github ? githubItems : giteaItems).get(item)
  if (kind === undefined) return undefined
  const provider = github ? "github" : "gitea"
  const name = `${owner}/${repo}`
  if (name.length > maxForgeRepoLength) return undefined
  const at = (key: string) => `${url.protocol}//${host}/${name}/${item}/${key}`
  if (kind === "commit") {
    if (!commitSha.test(id)) return undefined
    const sha = id.toLowerCase()
    return { kind, forge: { provider, repo: name, sha }, url: at(sha) }
  }
  const number = Number(id)
  return itemNumber.test(id) && Number.isSafeInteger(number)
    ? { kind, forge: { provider, repo: name, number }, url: at(String(number)) }
    : undefined
}

const forgeItem = (target: string, sites?: JiraSites): RecognisedLink | undefined => {
  const found = forgeItemAt(target, sites)
  return found === undefined ? undefined : { kind: found.kind, forge: found.forge }
}

/**
 * The forge item at an address, with the address it has by its parts alone:
 * the scheme, the host as it parses (lower case, no default port, no final
 * dot), the repository and the item, with no query, fragment or anything
 * after the item. Two addresses of one item have the same one, so it names
 * the item: what a subscription follows and what its metadata is kept under
 * (events-integrations 0002, 0004). None when the address is not a forge
 * item's, as `recogniseLink` reads it. `sites` are the Jira sites the
 * engineer added, where the caller knows them.
 */
export const recogniseForgeItem = forgeItemAt

/**
 * Whether the address could be a forge item's at some Coordinator: one this
 * recogniser reads, or a Jira issue's at a host that may be an added site.
 * What a schema checks before the Coordinator reads it with its own sites.
 */
export const couldBeForgeItem = (target: string) =>
  forgeItemAt(target) !== undefined || forgeItemAt(target, anyJiraSite) !== undefined

/**
 * What a link's target is, by its text: a pull request, an issue or a commit
 * at GitHub (github.com) or at a Gitea (any other host, with Gitea's paths:
 * `/owner/repo/pulls/1`, `/owner/repo/issues/1`, `/owner/repo/commit/<sha>`),
 * or an issue at a Jira site (`*.atlassian.net`, or one of `sites`);
 * otherwise a web address is a `url`, and anything else a `path`. A workstream
 * or an entry is never recognised: its id alone does not say which it is.
 */
export const recogniseLink = (target: string, sites?: JiraSites): RecognisedLink =>
  forgeItem(target, sites) ?? { kind: isWebAddress(target) ? "url" : "path" }

/**
 * The kind of a link written before links had one: a web address, or a path,
 * as the app told them apart then, by how the target starts. Never a forge
 * item, so that an old link reads as it was written.
 */
export const legacyLinkKind = (target: string): "url" | "path" =>
  webAddressStart.test(target) ? "url" : "path"

/**
 * The forge item a link of `kind` names, when its target is recognised as
 * that same kind; otherwise none, and the link keeps its kind with only its
 * target.
 */
export const forgeItemOf = (
  kind: string,
  target: string,
  sites?: JiraSites
): RecognisedForgeItem | undefined => {
  if (!isForgeLinkKind(kind)) return undefined
  const recognised = forgeItem(target, sites)
  return recognised?.kind === kind ? recognised.forge : undefined
}

/**
 * A forge item's identity, for what enabled workflows hear of (workflows
 * 0009), as the one address its provider has for it: the host as the poller
 * resolves it, over HTTPS; the repository in lower case, since no forge tells
 * its letters' case apart; its kind; and its number or sha. A Jira issue's is
 * its key. Every address of an item gives the same one, and it is what the
 * poller reads. `url` is an address as `forgeItemRefOf` writes it.
 */
export const canonicalItemUrl = (url: string): string => {
  const { host, pathname } = new URL(url)
  const at = integrationKeyOfHost(host)?.host ?? host
  // A Jira issue's path is `/browse/KEY-N`; a forge item's has four parts.
  const isForge = pathname.split("/").length > 3
  return `https://${at}${isForge ? pathname.toLowerCase() : pathname}`
}
