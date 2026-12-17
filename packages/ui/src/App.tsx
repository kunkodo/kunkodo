import { CSPProvider } from "@base-ui/react/csp-provider"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createHashHistory, RouterProvider, type RouterHistory } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { type AppClient, AppContextProvider } from "./AppContext.tsx"
import type { HostConfig } from "./HostConfig.ts"
import { useRefetchOnReconnect } from "./hooks/useRefetchOnReconnect.ts"
import { createAppRouter } from "./router.tsx"

export type { AppClient } from "./AppContext.tsx"

export interface AppProps {
  readonly config: HostConfig
  readonly client: AppClient
  /**
   * Where the routes live in the page's address. The hash by default: the
   * desktop page is `kunkodo://app/`, one file, so the path must stay `/` for a
   * reload to find it. Stories and tests pass a memory history.
   */
  readonly history?: RouterHistory
}

const makeQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        // The page is the only window; focus says nothing about staleness.
        refetchOnWindowFocus: false,
        retry: 1
      }
    }
  })

/** The shared Kunkodo application: the shell, its pages, and their data. */
export function App({ config, client, history }: AppProps) {
  const [queryClient] = useState(makeQueryClient)
  const [router] = useState(() =>
    createAppRouter({ client, queryClient }, history ?? createHashHistory())
  )
  useRefetchOnReconnect(client.connection, queryClient)
  const context = useMemo(() => ({ client, config }), [client, config])
  return (
    // The desktop page's policy refuses inline <style> elements (styles.css).
    <CSPProvider disableStyleElements>
      <AppContextProvider value={context}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppContextProvider>
    </CSPProvider>
  )
}
