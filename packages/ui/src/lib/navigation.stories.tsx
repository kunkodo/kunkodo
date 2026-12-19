// `watchNavigation` against a real router, in the browser: a router outside
// one takes itself for a server and loads nothing on navigating.
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter
} from "@tanstack/react-router"
import { expect } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { watchNavigation } from "./navigation.ts"

const meta = preview.meta({
  title: "Lib/watchNavigation",
  render: () => <p>A router without a page: see the tests.</p>
})

const routerWithSlowPage = (slow: Promise<void>) => {
  const root = createRootRoute()
  return createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
      createRoute({ getParentRoute: () => root, path: "/slow", loader: () => slow })
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] })
  })
}

/**
 * Only a host for the tests, which check a router and not a picture: its
 * sentence is not worth a snapshot.
 */
export const RouterWithoutAPage = meta.story(noSnapshot)

RouterWithoutAPage.test("sees a slow navigation start", noSnapshot, async () => {
  const slow = Promise.withResolvers<void>()
  const router = routerWithSlowPage(slow.promise)
  await router.load()
  const watch = watchNavigation(router)
  await expect(watch.started()).toBe(false)
  const going = router.navigate({ to: "/slow" as never })
  await new Promise((resolve) => setTimeout(resolve, 0))
  // Begun, though its page is still loading.
  await expect(watch.started()).toBe(true)
  await expect(router.state.resolvedLocation?.pathname).toBe("/")
  slow.resolve()
  await going
  watch.stop()
})

RouterWithoutAPage.test("sees nothing once stopped", noSnapshot, async () => {
  const router = routerWithSlowPage(Promise.resolve())
  await router.load()
  const watch = watchNavigation(router)
  watch.stop()
  await router.navigate({ to: "/slow" as never })
  await expect(watch.started()).toBe(false)
})
