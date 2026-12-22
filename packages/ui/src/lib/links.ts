import type { JiraSiteRecognition } from "@kunkodo/client"
import {
  type Entry,
  type ForgeItem,
  isForgeLinkKind,
  type KnownLinkKind,
  knownLinkKinds,
  type Link,
  makeLink,
  type RecognisedLink,
  recogniseLink
} from "@kunkodo/protocol"

// How the app names and shows a link of each kind (workstream-coordinator-core
// 0026). A kind a later version adds is shown by its name, with its target.

const kindLabels: Record<KnownLinkKind, string> = {
  url: "Web page",
  path: "Path",
  workstream: "Workstream",
  entry: "Entry",
  "pull-request": "Pull request",
  issue: "Issue",
  commit: "Commit"
}

const known = new Set<string>(knownLinkKinds)

export const isKnownLinkKind = (kind: string): kind is KnownLinkKind => known.has(kind)

/** The kind in words, or a later version's kind by its own name. */
export const linkKindLabel = (kind: string): string =>
  isKnownLinkKind(kind) ? kindLabels[kind] : kind

/** The kinds the editor offers, in its order. */
export const linkKindOptions = knownLinkKinds.map((kind) => ({
  value: kind,
  label: kindLabels[kind]
}))

/**
 * A forge item as its provider names it: `owner/repo#12`, `owner/repo@abc1234`
 * for a commit, and a Jira issue by its key, `OPS-12`.
 */
export const forgeItemName = ({ provider, repo, number, sha }: ForgeItem): string =>
  number !== undefined
    ? provider === "jira"
      ? `${repo}-${number}`
      : `${repo}#${number}`
    : sha !== undefined
      ? `${repo}@${sha.slice(0, 7)}`
      : repo

/** The end of an id, enough to tell it apart on screen. */
export const shortId = (id: string): string => `…${id.slice(-8)}`

const firstLine = (text: string, limit = 80) => {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

/** An entry named by what it says: a decision's choice, or the first line of its text. */
export const entryName = (entry: Entry): string | undefined => {
  const { body } = entry
  switch (body.type) {
    case "decision":
      return firstLine(body.choice)
    case "note":
    case "report":
      return firstLine(body.text)
    case "review":
      return `A review (${body.verdict})`
    case "check":
      return `A check of turn ${body.checkedTurn.turn}`
    case "evidence":
      return `The evidence of turn ${body.turn.turn}`
    case "pointer":
      return `An outside action in turn ${body.turn.turn}`
    case "unknown":
      return undefined
  }
}

/** What a link shows: its main text, and a muted line after it. */
export interface LinkText {
  readonly text: string
  readonly detail?: string
  /** Shown in a monospace face, as a path or an address is. */
  readonly code: boolean
}

/**
 * The text of a link: its label first; a forge item by its repository and
 * number or short sha; a workstream or entry by its title, as far as the
 * page knows it, else the end of its id; anything else by its target.
 */
export const linkText = (link: Link, name?: string): LinkText => {
  const label = link.label
  const forge = isForgeLinkKind(link.kind) ? link.forge : undefined
  if (forge !== undefined) {
    const item = forgeItemName(forge)
    return label === undefined
      ? { text: item, code: true }
      : { text: label, detail: item, code: false }
  }
  if (link.kind === "workstream" || link.kind === "entry") {
    const named = name ?? `${linkKindLabel(link.kind)} ${shortId(link.target)}`
    return label === undefined
      ? { text: named, code: false }
      : { text: label, detail: named, code: false }
  }
  return label === undefined
    ? { text: link.target, code: true }
    : { text: label, detail: link.target, code: false }
}

/** A link as the editor has it while it is being edited. */
export interface LinkDraft {
  readonly target: string
  readonly label: string
  /**
   * The kind chosen, or `undefined` to recognise it from the target when it
   * is saved. Kept apart from the kinds, so that any kind, even one a later
   * version names `detect`, stays as it is.
   */
  readonly kind: string | undefined
}

/** A link the editor adds: no address yet, its kind to be recognised. */
export const emptyLinkDraft: LinkDraft = { target: "", label: "", kind: undefined }

/**
 * A stored link in the editor: its kind recognised when recognising its
 * target gives the kind it has, so that a changed address is recognised
 * again; else its own kind, kept.
 */
export const linkDraft = ({ target, label, kind }: Link): LinkDraft => ({
  target,
  label: label ?? "",
  kind: recogniseLink(target).kind === kind ? undefined : kind
})

/**
 * How a link's target is recognised: as the client does, with the Jira sites
 * the engineer added once the Coordinator listed them, and `sites-unknown`
 * while what the address is depends on a list not read yet
 * (evidence-pointers-jira 0015).
 */
export type LinkRecogniser = (target: string) => JiraSiteRecognition<RecognisedLink>

/** Recognition with no added Jira site: `*.atlassian.net` alone, as the protocol knows. */
export const withoutAddedSites: LinkRecogniser = (target) => ({
  type: "known",
  value: recogniseLink(target)
})

/**
 * What recognising the target would make of it, for the editor to show; none
 * while it waits for the Jira sites.
 */
export const detectedKind = (
  target: string,
  recognise: LinkRecogniser = withoutAddedSites
): KnownLinkKind | undefined => {
  const found = recognise(target.trim())
  return found.type === "known" ? found.value.kind : undefined
}

/**
 * The rows, by index, whose kind is to be detected and waits for the Jira
 * sites: what they are is not known until the Coordinator lists the sites.
 */
export const linksWaitingForSites = (
  drafts: ReadonlyArray<LinkDraft>,
  recognise: LinkRecogniser
): ReadonlyArray<number> =>
  drafts.flatMap((draft, row) =>
    draft.kind === undefined &&
    draft.target.trim() !== "" &&
    recognise(draft.target.trim()).type === "sites-unknown"
      ? [row]
      : []
  )

/**
 * The links the editor saves: empty rows dropped, the rest trimmed and their
 * kinds resolved, a kind to detect by `recognise`, so that an issue at an
 * added Jira site is sent as an issue. A row still waiting for the sites is
 * resolved as the protocol would; the forms wait until none is.
 */
export const linksFromDrafts = (
  drafts: ReadonlyArray<LinkDraft>,
  recognise: LinkRecogniser = withoutAddedSites
): ReadonlyArray<Link> =>
  drafts
    .filter((draft) => draft.target.trim() !== "")
    .map(({ target, label, kind }) => {
      const trimmed = target.trim()
      const found = kind === undefined ? recognise(trimmed) : undefined
      const resolved = kind ?? (found?.type === "known" ? found.value.kind : undefined)
      return makeLink({
        target: trimmed,
        ...(label.trim() === "" ? {} : { label: label.trim() }),
        ...(resolved === undefined ? {} : { kind: resolved })
      })
    })
