// For stories only: what a view needs around it to render outside the app.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider
} from "@tanstack/react-router"
import { type ComponentType, createContext, type ReactNode, useContext, useState } from "react"

const View = createContext<ReactNode>(null)

function Root() {
  return <>{useContext(View)}</>
}

const routerOfOne = () =>
  createRouter({
    routeTree: createRootRoute({ component: Root }),
    history: createMemoryHistory({ initialEntries: ["/"] })
  })

/**
 * Renders a view inside a router of its own, at `/`, so that its links work
 * without the app's routes. The view goes through a context, so a story whose
 * args change renders again in the same router.
 */
export function InRouter({
  children,
  router: loaded
}: {
  readonly children: ReactNode
  readonly router?: ReturnType<typeof routerOfOne>
}) {
  const [router] = useState(() => loaded ?? routerOfOne())
  return (
    <View.Provider value={children}>
      <RouterProvider router={router as never} />
    </View.Provider>
  )
}

/**
 * A story loader: a router that has already matched `/`. A router renders its
 * first match only once it has loaded it, after React's first render, so a
 * play function would query an empty canvas. With this loader the view is
 * there when the story renders. Use it with `withRouter`.
 */
export const loadRouter = async () => {
  const router = routerOfOne()
  await router.load()
  return { router }
}

/** A story decorator: the story inside `InRouter`, on `loadRouter`'s router. */
export const withRouter = (
  Story: ComponentType,
  context?: { readonly loaded?: { readonly router?: ReturnType<typeof routerOfOne> } }
) => (
  <InRouter {...(context?.loaded?.router ? { router: context.loaded.router } : {})}>
    <Story />
  </InRouter>
)
