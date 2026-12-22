import type { ForgeItemRow, IntegrationsState, JiraSiteRecognition } from "@kunkodo/client"
import { type ForgeItemRef, forgeItemRefOf, type IntegrationKey } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useEffect, useMemo } from "react"
import { useStore } from "../AppContext.tsx"
import type { LinkRecogniser } from "../lib/links.ts"
import { useCoordinator } from "./useWorkstreams.ts"

/** What the Coordinator last read of a forge item, by any address of it. */
export type ForgeItemLookup = (address: string) => ForgeItemRow | undefined

/**
 * What the Coordinator last read of each forge item, from its feed: an item
 * found by the address the Coordinator keeps it under, as an event or a
 * stored link names it (`forgeItemUrlForLink`), or by any other of its
 * addresses that its parts give (`forgeItemRefOf`). Undefined for one with
 * nothing read yet.
 */
export const useForgeItems = (): ForgeItemLookup => {
  const { forgeItems } = useCoordinator()
  const { data } = useLiveQuery(() => forgeItems)
  return useMemo(() => {
    const byUrl = new Map(
      ((data as ReadonlyArray<ForgeItemRow> | undefined) ?? []).map((row) => [row.item.url, row])
    )
    return (address: string) => {
      const exact = byUrl.get(address)
      if (exact !== undefined) return exact
      const url = forgeItemRefOf(address)?.url
      return url === undefined ? undefined : byUrl.get(url)
    }
  }, [data])
}

/**
 * The integrations as the Coordinator last answered, read while this is
 * mounted and again after each reconnect (0013): only the current read
 * updates them.
 */
export const useIntegrations = (enabled = true): IntegrationsState => {
  const coordinator = useCoordinator()
  useEffect(() => (enabled ? coordinator.openIntegrations() : undefined), [coordinator, enabled])
  return useStore(coordinator.integrations)
}

/**
 * Whether the Coordinator says the host waits for a token: it has items
 * followed or linked from a decision there, and no token to read them with
 * (events-integrations 0010). `undefined` until a list is read. A host it
 * does not name may have no token either, but its items would not be read
 * with one: a workstream's own links are not polled.
 */
export const needsToken = (
  state: IntegrationsState,
  key: IntegrationKey | undefined
): boolean | undefined => {
  const { snapshot } = state
  if (key === undefined || snapshot === undefined) return undefined
  return snapshot.hostsWithoutToken.some(
    ({ provider, host }) => provider === key.provider && host === key.host
  )
}

/**
 * How the page recognises a link's target or a followed address: with the
 * Jira sites the Coordinator listed, and `sites-unknown` while what an
 * address is depends on a list not read yet (evidence-pointers-jira 0015).
 * The client reads the list as it recognises; the page renders again
 * whenever the list is read again.
 */
export const useLinkRecogniser = (): LinkRecogniser => {
  const coordinator = useCoordinator()
  useStore(coordinator.integrations)
  return coordinator.recogniseLink
}

/** Why a form waits to send links whose kind depends on the Jira sites. */
export const waitingForSites = (rows: ReadonlyArray<number>): string | undefined =>
  rows.length === 0
    ? undefined
    : `Waiting for the Workstream Coordinator's list of Jira sites, to tell what ${
        rows.length === 1
          ? `link ${rows[0]! + 1} is`
          : `links ${rows.map((row) => row + 1).join(", ")} are`
      }.`

/** The forge item at an address, recognised as `useLinkRecogniser` recognises a link. */
export type ForgeItemRecogniser = (address: string) => JiraSiteRecognition<ForgeItemRef | undefined>

/** The item at an address with the Jira sites the Coordinator listed, as a follow sends it. */
export const useForgeItemRecogniser = (): ForgeItemRecogniser => {
  const coordinator = useCoordinator()
  useStore(coordinator.integrations)
  return coordinator.forgeItemRefOf
}
