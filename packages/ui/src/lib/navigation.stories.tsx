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
import { watchNavigation } from "./navigation.ts"

const meta = preview.meta({
  title: "Lib/watchNavigation",
  render: () => <p>A router without a page: see the play function.</p>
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

export const SeesASlowNavigationStart = meta.story({
  async play() {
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
  }
})

export const SeesNothingOnceStopped = meta.story({
  async play() {
    const router = routerWithSlowPage(Promise.resolve())
    await router.load()
    const watch = watchNavigation(router)
    watch.stop()
    await router.navigate({ to: "/slow" as never })
    await expect(watch.started()).toBe(false)
  }
})
