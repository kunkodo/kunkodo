import { Schema } from "effect"
import { openEnum } from "./Extensible.ts"
import { forgeLinkKinds, type JiraSites, recogniseForgeItem } from "./LinkRecognition.ts"
import { Timestamp } from "./Session.ts"
import { ForgeItem, maxLinkTargetLength, wellFormed } from "./Workstream.ts"

// Items at a forge as the Coordinator follows them (events-integrations 0002,
// 0004, 0005): which item, who wrote something there and how far the forge
// vouches for them, and what the Coordinator last read of it.

/** A commit's sha, as a forge gives it: lower-case hex. */
export const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/))

/**
 * A pull request, issue or commit at a forge, by its address. `url` is the
 * address by the item's parts alone (`recogniseForgeItem`), so it names the
 * item: two links to one item, written differently, follow the same one. The
 * kind is open, as a link's is: a client shows one a later version adds by
 * its address.
 */
export const ForgeItemRef = Schema.Struct({
  kind: openEnum(forgeLinkKinds),
  url: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxLinkTargetLength)),
  forge: ForgeItem
})
export type ForgeItemRef = typeof ForgeItemRef.Type

/**
 * The item at an address, or none when the address is not a forge item's.
 * `sites` are the Jira sites the engineer added, where the caller knows them.
 */
export const forgeItemRefOf = (address: string, sites?: JiraSites): ForgeItemRef | undefined => {
  const found = recogniseForgeItem(address, sites)
  return found === undefined ? undefined : { kind: found.kind, url: found.url, forge: found.forge }
}

/**
 * How far an author at a forge is vouched for (team-coordinator 0007):
 * `engineer`, a member of the Coordinator, by an account that one of their
 * machines reported, or the account of the Coordinator's own token; `vouched`,
 * an owner, member or collaborator of the repository; `unvouched`, anyone else.
 */
export const knownForgeTrust = ["engineer", "vouched", "unvouched"] as const
export const KnownForgeTrust = Schema.Literals(knownForgeTrust)
export type KnownForgeTrust = typeof KnownForgeTrust.Type

/** Open when read: a level a later version adds is weighed as `unvouched`. */
export const ForgeTrust = openEnum(knownForgeTrust)
export type ForgeTrust = typeof ForgeTrust.Type

/** A login at a forge: GitHub's are at most 39 characters, Gitea's 40. */
export const ForgeLogin = Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(255))

/**
 * An account's id at its provider, which never becomes another account's as a
 * login can: GitHub's and Gitea's number, or an Atlassian account id.
 */
export const ForgeAccountId = Schema.NonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[\x21-\x7e]+$/)
)

/**
 * A pull request's or issue's state. Open when read. A Jira issue is open or
 * closed by its status's category (`done` is closed), and keeps the status's
 * own name beside it (`ForgeStatusName`).
 */
export const knownForgeItemStates = ["open", "closed", "merged"] as const
export const KnownForgeItemState = Schema.Literals(knownForgeItemStates)
export type KnownForgeItemState = typeof KnownForgeItemState.Type
export const ForgeItemState = openEnum(knownForgeItemStates)

/** A Jira status's own name, such as `In Review`, as the site names it. */
export const ForgeStatusName = Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(255))

/** The combined state of a commit's checks. Open when read. */
export const knownForgeCheckStates = ["pending", "success", "failure", "error"] as const
export const KnownForgeCheckState = Schema.Literals(knownForgeCheckStates)
export type KnownForgeCheckState = typeof KnownForgeCheckState.Type
export const ForgeCheckState = openEnum(knownForgeCheckStates)

/**
 * What the Coordinator last read of a forge item (0004), kept beside the
 * entries, which never change: its title, its state (and a Jira issue's
 * status name), a pull request's head commit and the combined state of its
 * checks, each when the forge said, and when it was read. A new reading
 * replaces the last whole.
 */
export const ForgeItemMetadata = Schema.Struct({
  item: ForgeItemRef,
  title: Schema.optionalKey(Schema.String.check(wellFormed, Schema.isMaxLength(1000))),
  state: Schema.optionalKey(ForgeItemState),
  status: Schema.optionalKey(ForgeStatusName),
  headSha: Schema.optionalKey(CommitSha),
  checks: Schema.optionalKey(ForgeCheckState),
  fetchedAt: Timestamp
})
export type ForgeItemMetadata = typeof ForgeItemMetadata.Type
