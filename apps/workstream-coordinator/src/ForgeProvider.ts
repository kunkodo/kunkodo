import type { ForgeItemRef, IntegrationKey, KnownForgeTrust } from "@kunkodo/protocol"
import type { ForgeActor } from "./ForgeReading.ts"
import { Context, Effect, Layer, type Redacted, Schema } from "effect"
import { HttpClient } from "effect/http"
import { type ForgeFailure, ForgeRequestFailed, type ForgeMeter } from "./ForgeHttp.ts"
import { ForgeReading } from "./ForgeReading.ts"
import { connectGitea, giteaWhoAmI } from "./Gitea.ts"
import { connectGitHub, githubWhoAmI } from "./GitHub.ts"

/** What a poller needs to read a host: its token and the account it belongs to. */
export interface ForgeAccess {
  readonly key: IntegrationKey
  readonly token: Redacted.Redacted<string>
  readonly login: string
  /**
   * The token's own user's id at the forge: an author with that id is the
   * engineer (0005). Ids, unlike logins, are never given to another account.
   */
  readonly userId: number
}

/** The token's own user. */
export interface ForgeAccount {
  readonly login: string
  readonly id: number
}

/** A reading of an item, without when it was read or what it is based on: the poller adds those. */
export type ItemReading = Omit<ForgeReading, "fetchedAt" | "basedOn">

/**
 * A connection to one host with one token. It keeps the ETags of what it
 * read, to spend less of the forge's limit; every reading is still whole.
 */
export interface ForgeConnection {
  readItem(item: ForgeItemRef): Effect.Effect<ItemReading, ForgeFailure>
  /** Starts a round of polling: what was learnt of who collaborates is asked again. */
  readonly startRound: Effect.Effect<void>
  readonly meter: Effect.Effect<ForgeMeter>
}

/** Someone an answer names: their login, and their id where it gives one. */
export interface ForgeIdentity {
  readonly login: string
  readonly id?: number | undefined
}

/**
 * Who someone is to a repository, for an author's trust (0005, 0010): the
 * engineer, when their id is the token's own user's; never an app's account;
 * vouched for only on the repository's word (GitHub's `author_association`,
 * the owner, a collaborator check that answers yes) or an act only a
 * collaborator can do (merging, closing another's item); otherwise not.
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
   * `author_association` where it gives one, which is then the whole answer;
   * `implied` is for an act that needs a collaborator's access. Otherwise the
   * owner is vouched for, and anyone else is asked of the forge, once a round.
   */
  const trustOf = Effect.fnUntraced(function* (
    repo: string,
    who: ForgeIdentity,
    how: { readonly association?: string; readonly implied?: boolean } = {}
  ): Effect.fn.Return<KnownForgeTrust, ForgeFailure> {
    if (who.id !== undefined && who.id === options.engineerId) return "engineer"
    // An app's account is nobody's collaborator, whatever it did.
    if (who.login.toLowerCase().endsWith("[bot]")) return "unvouched"
    if (how.implied === true) return "vouched"
    if (how.association !== undefined) {
      return ["OWNER", "MEMBER", "COLLABORATOR"].includes(how.association) ? "vouched" : "unvouched"
    }
    const owner = repo.split("/")[0] ?? ""
    if (who.login.toLowerCase() === owner.toLowerCase()) return "vouched"
    return (yield* collaborates(repo, who.login)) ? "vouched" : "unvouched"
  })

  /** An actor of a reading: who, with their trust. */
  const actor = Effect.fnUntraced(function* (
    repo: string,
    who: ForgeIdentity,
    how?: { readonly association?: string; readonly implied?: boolean }
  ) {
    return { login: who.login, trust: yield* trustOf(repo, who, how) } satisfies ForgeActor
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
 * github.com, through api.github.com, and a Gitea at any other host, through
 * its `/api/v1`. Read only, and always over HTTPS, whatever the item's
 * address says: a token is never sent in the clear.
 */
export class ForgeProvider extends Context.Service<
  ForgeProvider,
  {
    /** The account the token belongs to: the provider's "who am I". */
    whoAmI(
      key: IntegrationKey,
      token: Redacted.Redacted<string>
    ): Effect.Effect<ForgeAccount, ForgeFailure>
    connect(access: ForgeAccess): Effect.Effect<ForgeConnection>
  }
>()("kunkodo/workstream-coordinator/ForgeProvider") {
  static readonly layer = Layer.effect(
    ForgeProvider,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient

      const whoAmI = Effect.fn("ForgeProvider.whoAmI")(function* (
        key: IntegrationKey,
        token: Redacted.Redacted<string>
      ) {
        return key.provider === "github"
          ? yield* githubWhoAmI(http, token)
          : yield* giteaWhoAmI(http, key.host, token)
      })

      const connect = (access: ForgeAccess) =>
        Effect.sync((): ForgeConnection => {
          const connection =
            access.key.provider === "github"
              ? connectGitHub(http, access)
              : connectGitea(http, access)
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
                  Schema.decodeUnknownEffect(ForgeReading)({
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
