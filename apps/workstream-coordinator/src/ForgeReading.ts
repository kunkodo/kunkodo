import {
  CommitSha,
  couldBeForgeItem,
  ForgeAccountId,
  ForgeLogin,
  ForgeStatusName,
  KnownForgeCheckState,
  KnownForgeItemState,
  KnownForgeTrust,
  Markdown,
  maxLinkTargetLength,
  Timestamp,
  wellFormed
} from "@kunkodo/protocol"
import { Schema } from "effect"

// What the poller read of one forge item (events-integrations 0004, 0005,
// 0008), as it hands it to the store: closed, with each author's trust
// already worked out from the provider's data. The store derives the item
// from the address and the changes from the difference with the reading it
// keeps, so nothing the poller says can disagree with the item.

/**
 * Who did something at the forge: their login there, how far the forge vouches
 * for them, and their account's id where the forge gives one. `engineer` here
 * is the token's own account: whether it is a member's the store finds by the
 * id, as it keeps the reading (team-coordinator 0023). The provider is the
 * item's.
 */
export const ForgeActor = Schema.Struct({
  login: ForgeLogin,
  trust: KnownForgeTrust,
  accountId: Schema.optionalKey(ForgeAccountId)
})
export type ForgeActor = typeof ForgeActor.Type

// The store reads the item from it with the Jira sites it knows, and refuses
// one it does not read.
const address = Schema.NonEmptyString.check(
  wellFormed,
  Schema.isMaxLength(maxLinkTargetLength),
  Schema.makeFilter(
    (url: string) =>
      couldBeForgeItem(url) || "Expected the address of a pull request, issue or commit"
  )
)

/**
 * A comment on the item, as the forge has it. No author when the forge names
 * nobody, as for a deleted account: the store records no login (0008).
 */
export const ForgeComment = Schema.Struct({
  id: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(200)),
  url: Schema.optionalKey(
    Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxLinkTargetLength))
  ),
  author: Schema.optionalKey(ForgeActor),
  body: Markdown,
  createdAt: Timestamp
})
export type ForgeComment = typeof ForgeComment.Type

/**
 * One reading of an item. Each of its state, head and checks names who last
 * changed it, where the forge says (who merged or closed it, the pusher, the
 * check's app). A Jira issue's state has its status's own name too. `comments` are those the poller saw; the store records each
 * id once. `basedOn` is the version of the stored reading the poller last
 * saw, or null when it saw none: a reading based on any other is stale.
 */
export const ForgeReading = Schema.Struct({
  address,
  title: Schema.optionalKey(Schema.String.check(wellFormed, Schema.isMaxLength(1000))),
  state: Schema.optionalKey(
    Schema.Struct({
      value: KnownForgeItemState,
      status: Schema.optionalKey(ForgeStatusName),
      by: Schema.optionalKey(ForgeActor)
    })
  ),
  head: Schema.optionalKey(Schema.Struct({ sha: CommitSha, by: Schema.optionalKey(ForgeActor) })),
  checks: Schema.optionalKey(
    Schema.Struct({ state: KnownForgeCheckState, by: Schema.optionalKey(ForgeActor) })
  ),
  comments: Schema.Array(ForgeComment),
  fetchedAt: Timestamp,
  basedOn: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))
})
export type ForgeReading = typeof ForgeReading.Type

/**
 * The reading was based on a version of the item that is no longer the
 * stored one: another reading was kept since. Nothing was written; the
 * poller reads the item again.
 */
export class StaleForgeReading extends Schema.TaggedError<StaleForgeReading>()(
  "StaleForgeReading",
  { address: Schema.String, current: Schema.NullOr(Schema.Int) }
) {}
