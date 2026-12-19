import type { AnyRouter } from "@tanstack/react-router"

/**
 * Watches for the engineer going elsewhere: `started` is true once any
 * navigation has begun since the watch did, also one whose page is still
 * loading. `stop` ends the watch.
 */
export const watchNavigation = (router: Pick<AnyRouter, "subscribe">) => {
  let started = false
  const stop = router.subscribe("onBeforeNavigate", () => {
    started = true
  })
  return { started: () => started, stop }
}
