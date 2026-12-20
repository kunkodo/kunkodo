import type { ForgeItemRef, IntegrationKey, KnownForgeTrust } from "@kunkodo/protocol"
import { Context, Effect, Layer, type Redacted, Schema } from "effect"
import { HttpClient } from "effect/http"
import { type ForgeFailure, ForgeRequestFailed, type ForgeMeter } from "./ForgeHttp.ts"
import { ForgeReading } from "./ForgeReading.ts"
import { connectGitea, giteaWhoAmI } from "./Gitea.ts"
import { connectGitHub, githubWhoAmI } from "./GitHub.ts"

/** What a poller needs to read a host: its token and the login it belongs to. */
export interface ForgeAccess {
  readonly key: IntegrationKey
  readonly token: Redacted.Redacted<string>
  /** The token's own user: an author by that login is the engineer (0005). */
  readonly login: string
}

/** A reading of an item, without when it was read or what it is based on: the poller adds those. */
export type ItemReading = Omit<ForgeReading, "fetchedAt" | "basedOn">

/**
 * A connection to one host with one token. It keeps the ETags of what it
 * read, so an item read again unchanged is not `fresh`: nothing about it
 * needs keeping.
 */
export interface ForgeConnection {
  readItem(
    item: ForgeItemRef
  ): Effect.Effect<{ readonly reading: ItemReading; readonly fresh: boolean }, ForgeFailure>
  /** Starts a round of polling: what was learnt of who collaborates is asked again. */
  readonly startRound: Effect.Effect<void>
  readonly meter: Effect.Effect<ForgeMeter>
}

/**
 * Who someone is to a repository, for an author's trust (0005): the engineer,
 * when the login is the token's own; vouched for, when the forge says so or
 * when what they did needs the access a collaborator has; otherwise not.
 */
export const makeTrust = (options: {
  readonly engineer: string
  /** Whether the forge lists the login as a collaborator of the repository. */
  readonly collaborates: (repo: string, login: string) => Effect.Effect<boolean, ForgeFailure>
}) => {
  const engineer = options.engineer.toLowerCase()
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
   * The trust of `login` on `repo`. `association` is GitHub's
   * `author_association` where it gives one, which is then the whole answer;
   * `implied` is for an act that needs a collaborator's access, such as a
   * merge. The repository's owner is vouched for. Otherwise the forge is
   * asked, once a round.
   */
  const trustOf = Effect.fnUntraced(function* (
    repo: string,
    login: string,
    how: { readonly association?: string; readonly implied?: boolean } = {}
  ) {
    if (login.toLowerCase() === engineer) return "engineer" satisfies KnownForgeTrust
    if (how.implied === true) return "vouched" satisfies KnownForgeTrust
    if (how.association !== undefined) {
      return ["OWNER", "MEMBER", "COLLABORATOR"].includes(how.association)
        ? ("vouched" satisfies KnownForgeTrust)
        : ("unvouched" satisfies KnownForgeTrust)
    }
    const owner = repo.split("/")[0] ?? ""
    if (login.toLowerCase() === owner.toLowerCase()) return "vouched" satisfies KnownForgeTrust
    // An app's account is nobody's collaborator.
    if (login.endsWith("[bot]")) return "unvouched" satisfies KnownForgeTrust
    return (yield* collaborates(repo, login))
      ? ("vouched" satisfies KnownForgeTrust)
      : ("unvouched" satisfies KnownForgeTrust)
  })

  return { trustOf, startRound: Effect.sync(() => known.clear()) }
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
    /** The login the token belongs to: the provider's "who am I". */
    whoAmI(
      key: IntegrationKey,
      token: Redacted.Redacted<string>
    ): Effect.Effect<string, ForgeFailure>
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
                Effect.tap(({ reading }) =>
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
