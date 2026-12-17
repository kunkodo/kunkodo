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
export function InRouter({ children }: { readonly children: ReactNode }) {
  const [router] = useState(routerOfOne)
  return (
    <View.Provider value={children}>
      <RouterProvider router={router as never} />
    </View.Provider>
  )
}

/** A story decorator: the story inside `InRouter`. */
export const withRouter = (Story: ComponentType) => (
  <InRouter>
    <Story />
  </InRouter>
)
