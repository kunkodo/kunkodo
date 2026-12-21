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

/** A forge item, as read from its address. */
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

/** GitHub is github.com; a Gitea is any other host. */
export const githubHost = "github.com"

/** The most characters in a forge's host, with its port (`ForgeHost`). */
export const maxForgeHostLength = 260

/**
 * The forge at a host, and the host in the one spelling Kunkodo keeps for it:
 * lower case, no final dot, and a port only when it is not HTTPS's, since a
 * forge's API is read over HTTPS. `www.github.com` is GitHub at github.com;
 * any other host is a Gitea. Both a forge item's address and a host the
 * engineer types are read through it, so that they name one integration.
 * None when it is not a plain host, its port is out of range or it is too
 * long to keep.
 */
export const integrationKeyOfHost = (
  authority: string
): { readonly provider: "github" | "gitea"; readonly host: string } | undefined => {
  if (!plainAuthority.test(authority)) return undefined
  const url = parseWebAddress(`https://${authority}/`)
  if (url === undefined || url.port === "0") return undefined
  // Nothing rewritten but the case and HTTPS's port, as for an item's host.
  if (url.host !== authority.toLowerCase().replace(/:443$/, "")) return undefined
  const plain = url.host.replace(/\.(?=:|$)/, "")
  const host = plain === "www.github.com" ? githubHost : plain
  if (host.length > maxForgeHostLength) return undefined
  return { provider: host === githubHost ? "github" : "gitea", host }
}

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
  target: string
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
  const [owner, repo, item, id] = url.pathname.split("/").slice(1)
  if (owner === undefined || repo === undefined || item === undefined || id === undefined)
    return undefined
  if (!segment.test(owner) || !segment.test(repo)) return undefined
  // Only an item that an integration can read: one at a host it can name.
  const integration = integrationKeyOfHost(host)
  if (integration === undefined) return undefined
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

const forgeItem = (target: string): RecognisedLink | undefined => {
  const found = forgeItemAt(target)
  return found === undefined ? undefined : { kind: found.kind, forge: found.forge }
}

/**
 * The forge item at an address, with the address it has by its parts alone:
 * the scheme, the host as it parses (lower case, no default port, no final
 * dot), the repository and the item, with no query, fragment or anything
 * after the item. Two addresses of one item have the same one, so it names
 * the item: what a subscription follows and what its metadata is kept under
 * (events-integrations 0002, 0004). None when the address is not a forge
 * item's, as `recogniseLink` reads it.
 */
export const recogniseForgeItem = forgeItemAt

/**
 * What a link's target is, by its text: a pull request, an issue or a commit
 * at GitHub (github.com) or at a Gitea (any other host, with Gitea's paths:
 * `/owner/repo/pulls/1`, `/owner/repo/issues/1`, `/owner/repo/commit/<sha>`);
 * otherwise a web address is a `url`, and anything else a `path`. A workstream
 * or an entry is never recognised: its id alone does not say which it is.
 */
export const recogniseLink = (target: string): RecognisedLink =>
  forgeItem(target) ?? { kind: isWebAddress(target) ? "url" : "path" }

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
export const forgeItemOf = (kind: string, target: string): RecognisedForgeItem | undefined => {
  if (!isForgeLinkKind(kind)) return undefined
  const recognised = forgeItem(target)
  return recognised?.kind === kind ? recognised.forge : undefined
}
