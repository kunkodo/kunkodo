import type { ForgeItemRef, IntegrationKey, KnownForgeTrust } from "@kunkodo/protocol"
import type { ForgeActor } from "./ForgeReading.ts"
import { Context, Effect, Layer, type Redacted, Schema } from "effect"
import { HttpClient } from "effect/http"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { type ForgeFailure, type ForgeMeterHolder, ForgeRequestFailed } from "./ForgeHttp.ts"
import { ForgeReading } from "./ForgeReading.ts"
import type { ForgeHostToken, StoredForgeToken } from "./ForgeTokens.ts"
import { connectGitea, giteaWhoAmI } from "./Gitea.ts"
import { connectGitHub, githubWhoAmI } from "./GitHub.ts"
import { atlassianGateway, connectJira, JiraCloudIdUnknown, jiraWhoAmI } from "./Jira.ts"

/**
 * What a poller needs to read a host: its token and the account it belongs
 * to. At GitHub or a Gitea, the token's own user's id: an author with that id
 * has `engineer` trust (team-coordinator 0007), and ids, unlike logins, are
 * never given to another account. At a Jira site, the account id, the email and the cloudId
 * (evidence-pointers-jira 0013).
 */
export type ForgeAccess = StoredForgeToken

/** A token to check, as `SetForgeToken` gives it: a Jira site's with its email and cloudId. */
export interface TokenRequest {
  readonly key: IntegrationKey
  readonly token: Redacted.Redacted<string>
  readonly email?: string | undefined
  readonly cloudId?: string | undefined
}

/** A reading of an item, without when it was read or what it is based on: the poller adds those. */
export type ItemReading = Omit<ForgeReading, "fetchedAt" | "basedOn">

/**
 * A connection to one host with one token. A forge's keeps the ETags of what
 * it read, to spend less of the forge's limit; every reading is still whole.
 * A Jira site's searches the round's issues together, and reads only those
 * updated since each was last kept (evidence-pointers-jira 0013).
 */
export interface ForgeConnection {
  /**
   * The item's whole reading; or none when the connection knows it has not
   * changed since its reading was last kept (`kept`), as a Jira search says.
   */
  readItem(item: ForgeItemRef): Effect.Effect<ItemReading | undefined, ForgeFailure>
  /**
   * Starts a round of polling over `items`: what was learnt of who
   * collaborates is asked again, and what is cached for any other item is
   * dropped.
   */
  startRound(items: ReadonlyArray<ForgeItemRef>): Effect.Effect<void>
  /** The store kept the item's last reading. */
  kept(item: ForgeItemRef): Effect.Effect<void>
  /**
   * How many of the round's items it left for a later round, as a Jira site
   * leaves the suspects past the round's turns: none at a forge.
   */
  readonly deferred: Effect.Effect<number>
}

/** Someone an answer names: their login, and their id where it gives one. */
export interface ForgeIdentity {
  readonly login: string
  readonly id?: number | undefined
}

/**
 * Who someone is to a repository, for an author's trust (0005, 0010), on
 * affirmative evidence only: the engineer, when their id is the token's own
 * user's (the store knows the members' other accounts); vouched for, when the repository says they have a role there
 * (GitHub's `author_association` OWNER, MEMBER or COLLABORATOR, the owner's
 * name, or a collaborator check that answers yes); anyone else, an app's
 * account included, is unvouched.
 */
export const makeTrust = (options: {
  readonly engineerId: number
  /** Whether the forge lists the login as a collaborator of the repository. */
  readonly collaborates: (repo: string, login: string) => Effect.Effect<boolean, ForgeFailure>
}) => {
  const known = new Map<string, boolean>()
  const collaborates = Effect.fnUntraced(function* (repo: string, login: string) {
    const key = `${repo.toLowerCase()} ${login.toLowerCase()}`
    const found = known.get(key)
    if (found !== undefined) return found
    const answer = yield* options.collaborates(repo, login)
    known.set(key, answer)
    return answer
  })

  /**
   * The trust of `who` on `repo`. `association` is GitHub's
   * `author_association` of this person on this item, where it gives one,
   * which is then the whole answer. Otherwise the owner is vouched for, and
   * anyone else is asked of the forge, once a round.
   */
  const trustOf = Effect.fnUntraced(function* (
    repo: string,
    who: ForgeIdentity,
    association?: string
  ): Effect.fn.Return<KnownForgeTrust, ForgeFailure> {
    if (who.id !== undefined && who.id === options.engineerId) return "engineer"
    // An app's account is nobody's collaborator.
    if (who.login.toLowerCase().endsWith("[bot]")) return "unvouched"
    if (association !== undefined) {
      return ["OWNER", "MEMBER", "COLLABORATOR"].includes(association) ? "vouched" : "unvouched"
    }
    const owner = repo.split("/")[0] ?? ""
    if (who.login.toLowerCase() === owner.toLowerCase()) return "vouched"
    return (yield* collaborates(repo, who.login)) ? "vouched" : "unvouched"
  })

  /** An actor of a reading: who, with their trust. */
  const actor = Effect.fnUntraced(function* (
    repo: string,
    who: ForgeIdentity,
    association?: string
  ) {
    return {
      login: who.login,
      trust: yield* trustOf(repo, who, association),
      ...(who.id === undefined ? {} : { accountId: String(who.id) })
    } satisfies ForgeActor
  })

  return { trustOf, actor, startRound: Effect.sync(() => known.clear()) }
}

export type Trust = ReturnType<typeof makeTrust>

/** A repository's `owner/name` as a path, each part encoded. */
export const repoPath = (repo: string) =>
  repo
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")

/**
 * The forges the Coordinator reads (events-integrations 0004): GitHub at
 * github.com, through api.github.com; a Gitea at any other host, through its
 * `/api/v1`; and a Jira Cloud site through Atlassian's gateway
 * (evidence-pointers-jira 0014). The Coordinator's environment can explicitly
 * route a host to a literal loopback HTTP origin (0016): a Jira site's own
 * host for its `/_edge/tenant_info`, and `api.atlassian.com` for the gateway.
 * Item addresses never pick the API scheme.
 */
export class ForgeProvider extends Context.Service<
  ForgeProvider,
  {
    /**
     * The account the token belongs to, with the token, as it is kept: the
     * provider's "who am I". A Jira site whose cloudId is neither given nor
     * read fails with `JiraCloudIdUnknown`.
     */
    whoAmI(
      request: TokenRequest,
      meter: ForgeMeterHolder
    ): Effect.Effect<StoredForgeToken, ForgeFailure | JiraCloudIdUnknown>
    /** A connection metered by the host's own meter. */
    connect(access: ForgeAccess, meter: ForgeMeterHolder): Effect.Effect<ForgeConnection>
  }
>()("kunkodo/workstream-coordinator/ForgeProvider") {
  static readonly layer = Layer.effect(
    ForgeProvider,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const { forgeLoopbackOrigins } = yield* CoordinatorConfig
      const loopback = (host: string) =>
        Object.hasOwn(forgeLoopbackOrigins, host) ? forgeLoopbackOrigins[host] : undefined
      const originOf = (key: IntegrationKey) => loopback(key.host)
      const jiraOrigins = (key: IntegrationKey) => ({
        site: originOf(key),
        gateway: loopback(atlassianGateway)
      })

      const whoAmI = Effect.fn("ForgeProvider.whoAmI")(function* (
        request: TokenRequest,
        meter: ForgeMeterHolder
      ) {
        const { key, token } = request
        if (key.provider === "jira") {
          if (request.email === undefined) {
            return yield* new ForgeRequestFailed({
              problem: "refused",
              message: `A token for ${key.host} needs its account's email`
            })
          }
          return yield* jiraWhoAmI(
            http,
            { key, token, email: request.email, cloudId: request.cloudId },
            meter,
            jiraOrigins(key)
          )
        }
        const account =
          key.provider === "github"
            ? yield* githubWhoAmI(http, token, meter, originOf(key))
            : yield* giteaWhoAmI(http, key.host, token, meter, originOf(key))
        return {
          type: "forge",
          key,
          login: account.login,
          userId: account.id,
          token
        } satisfies ForgeHostToken
      })

      const connect = (access: ForgeAccess, meter: ForgeMeterHolder) =>
        Effect.sync((): ForgeConnection => {
          const connection =
            access.type === "jira"
              ? connectJira(http, access, meter, jiraOrigins(access.key))
              : access.key.provider === "github"
                ? connectGitHub(http, access, meter, originOf(access.key))
                : connectGitea(http, access, meter, originOf(access.key))
          const unreadable = (item: ForgeItemRef) =>
            new ForgeRequestFailed({
              problem: "unexpected",
              message: `What ${access.key.host} said of ${item.url} could not be kept`
            })
          return {
            ...connection,
            // Checked before the store sees it: a reading the store would
            // refuse is the forge's failure, not the store's.
            readItem: (item: ForgeItemRef) =>
              connection.readItem(item).pipe(
                Effect.tap((reading) =>
                  reading === undefined
                    ? Effect.void
                    : Schema.decodeUnknownEffect(ForgeReading)({
                        ...reading,
                        fetchedAt: 0,
                        basedOn: null
                      }).pipe(Effect.mapError(() => unreadable(item)))
                )
              )
          }
        })

      return ForgeProvider.of({ whoAmI, connect })
    })
  )
}
