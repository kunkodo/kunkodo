import { anyJiraSite, forgeItemRefOf, type JiraSites, recogniseLink } from "@kunkodo/protocol"
import { Effect } from "effect"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import type { Store } from "./Feed.ts"
import { hostTokensClient, type ListingState } from "./HostTokens.ts"
import type { Coordinator, CoordinatorRuntime } from "./WorkstreamCollections.ts"

type IntegrationList = Effect.Success<ReturnType<Coordinator["ListIntegrations"]>>

export type IntegrationsState = ListingState<IntegrationList>

/** Only a listing from the Coordinator establishes an added Jira site. */
export const listedJiraSites = (
  snapshot: IntegrationsState["snapshot"]
): ReadonlySet<string> | undefined =>
  snapshot &&
  new Set(
    snapshot.integrations.filter(({ provider }) => provider === "jira").map(({ host }) => host)
  )

export type JiraSiteRecognition<A> =
  | { readonly type: "known"; readonly value: A }
  | { readonly type: "sites-unknown" }

const call = <A, E>(send: (rpc: Coordinator) => Effect.Effect<A, E>) =>
  Effect.flatMap(CoordinatorClient, send)

/** The Coordinator's tokens, which read (events-integrations 0004). */
export function integrationsClient(runtime: CoordinatorRuntime, reconnect?: Store<number>) {
  const tokens = hostTokensClient({
    runtime,
    reconnect,
    list: call((rpc) => rpc.ListIntegrations({})),
    set: (input) => call((rpc) => rpc.SetForgeToken(input)),
    remove: (key) => call((rpc) => rpc.RemoveForgeToken(key))
  })

  function recognise<A>(
    target: string,
    read: (target: string, sites?: JiraSites) => A
  ): JiraSiteRecognition<A> {
    const sites = listedJiraSites(tokens.state.getSnapshot().snapshot)
    if (sites === undefined) {
      const item = forgeItemRefOf(target)
      // A site configuration can add a Jira item or replace Gitea recognition.
      if (
        item?.forge.provider === "gitea" ||
        (item === undefined && forgeItemRefOf(target, anyJiraSite) !== undefined)
      ) {
        return { type: "sites-unknown" }
      }
    }
    return { type: "known", value: read(target, sites) }
  }

  return {
    start: tokens.start,
    cleanup: tokens.cleanup,
    client: {
      integrations: tokens.state,
      pendingIntegrations: tokens.pending,
      recogniseLink: (target: string) => recognise(target, recogniseLink),
      forgeItemRefOf: (target: string) => recognise(target, forgeItemRefOf),
      listIntegrations: tokens.read,
      openIntegrations: tokens.open,
      refreshIntegrations: tokens.refresh,
      setForgeToken: tokens.set,
      removeForgeToken: tokens.remove
    }
  }
}
