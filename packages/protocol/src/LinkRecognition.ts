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

/** An `http:` or `https:` address with a host: what the app opens in a browser. */
export const isWebAddress = (target: string): boolean => /^https?:\/\/[^\s/?#]/i.test(target)

// A forge's address: the scheme, a host with no user name in it, and the
// path. The query and the fragment are allowed and ignored.
const forgeAddress = /^https?:\/\/([^/?#@\s]+)(\/[^?#\s]*)?(?:[?#]\S*)?$/i

/** The most UTF-16 code units in a forge repository's `owner/name`. */
export const maxForgeRepoLength = 200

const segment = /^[A-Za-z0-9._-]+$/
const itemNumber = /^[1-9][0-9]*$/
const commitSha = /^[0-9a-f]{7,64}$/i

const githubHosts = new Set(["github.com", "www.github.com"])

// The path segment after `owner/repo` that names each kind of item.
const githubItems: Record<string, ForgeLinkKind> = {
  pull: "pull-request",
  issues: "issue",
  commit: "commit"
}
const giteaItems: Record<string, ForgeLinkKind> = {
  pulls: "pull-request",
  issues: "issue",
  commit: "commit"
}

const forgeItem = (target: string): RecognisedLink | undefined => {
  const match = forgeAddress.exec(target)
  if (match === null) return undefined
  const host = (match[1] ?? "").toLowerCase().replace(/:[0-9]+$/, "")
  const [owner, repo, item, id] = (match[2] ?? "").split("/").slice(1)
  if (owner === undefined || repo === undefined || item === undefined || id === undefined)
    return undefined
  if (!segment.test(owner) || !segment.test(repo)) return undefined
  const github = githubHosts.has(host)
  const kind = (github ? githubItems : giteaItems)[item]
  if (kind === undefined) return undefined
  const provider = github ? "github" : "gitea"
  const name = `${owner}/${repo}`
  if (name.length > maxForgeRepoLength) return undefined
  if (kind === "commit") {
    return commitSha.test(id)
      ? { kind, forge: { provider, repo: name, sha: id.toLowerCase() } }
      : undefined
  }
  const number = Number(id)
  return itemNumber.test(id) && Number.isSafeInteger(number)
    ? { kind, forge: { provider, repo: name, number } }
    : undefined
}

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
 * as the app told them apart then. Never a forge item, so that an old link
 * reads as it was written.
 */
export const legacyLinkKind = (target: string): "url" | "path" =>
  isWebAddress(target) ? "url" : "path"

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
