import type { AgentKind } from "@kunkodo/protocol"
import type { QueryClient } from "@tanstack/react-query"
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type RouterHistory
} from "@tanstack/react-router"
import type { AppClient } from "./AppContext.tsx"
import { AppShell } from "./components/shell/AppShell.tsx"
import { agentDefaultsQuery, agentOptionsQuery, agentStatusQuery } from "./hooks/queries.ts"
import { agents } from "./lib/agents.ts"
import { CreateWorkstreamPage } from "./pages/CreateWorkstreamPage.tsx"
import { HomePage } from "./pages/HomePage.tsx"
import { NewSessionPage } from "./pages/NewSessionPage.tsx"
import { NotFoundPage } from "./pages/NotFoundPage.tsx"
import { ProjectsPage } from "./pages/ProjectsPage.tsx"
import { SettingsPage } from "./pages/SettingsPage.tsx"

/** What route loaders get: the client, and the cache of one-off calls. */
export interface RouterContext {
  readonly client: AppClient
  readonly queryClient: QueryClient
}

/**
 * Starts reading what choosing a mode and a model needs, for both agents,
 * without waiting: asking an agent for its models can take seconds, and the
 * page shows what it has meanwhile. Only on entering the routes that need it:
 * each call that is not cached runs an agent's CLI (Codex starts an
 * app-server), so links do not preload on hover.
 */
export const prefetchAgentChoices = ({ client, queryClient }: RouterContext) => {
  const prefetch = (agent: AgentKind) => {
    void queryClient.prefetchQuery(agentOptionsQuery(client, agent))
    void queryClient.prefetchQuery(agentDefaultsQuery(client, agent))
    void queryClient.prefetchQuery(agentStatusQuery(client, agent))
  }
  agents.forEach(prefetch)
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: AppShell,
  notFoundComponent: NotFoundPage
})

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomePage
})

const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects",
  component: ProjectsPage
})

const newSessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/$projectId/new",
  loader: ({ context }) => prefetchAgentChoices(context),
  component: NewSessionPage
})

const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sessions/$sessionId",
  component: lazyRouteComponent(() => import("./pages/SessionPage.tsx"), "SessionPage")
})

const newWorkstreamRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workstreams/new",
  component: CreateWorkstreamPage
})

// Its log renders Markdown, loaded with the page as the chat is.
const workstreamRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workstreams/$workstreamId",
  component: lazyRouteComponent(() => import("./pages/WorkstreamPage.tsx"), "WorkstreamPage")
})

// Its reports render Markdown, loaded with the page as the chat is.
const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inbox",
  component: lazyRouteComponent(() => import("./pages/InboxPage.tsx"), "InboxPage")
})

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  loader: ({ context }) => prefetchAgentChoices(context),
  component: SettingsPage
})

const workflowsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workflows",
  component: lazyRouteComponent(() => import("./pages/WorkflowsPage.tsx"), "WorkflowsPage")
})

const workflowRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workflows/runs/$runId",
  component: lazyRouteComponent(() => import("./pages/WorkflowRunPage.tsx"), "WorkflowRunPage")
})

const routeTree = rootRoute.addChildren([
  homeRoute,
  projectsRoute,
  newSessionRoute,
  sessionRoute,
  newWorkstreamRoute,
  workstreamRoute,
  inboxRoute,
  workflowsRoute,
  workflowRunRoute,
  settingsRoute
])

/**
 * The application's routes, in code (client decision on routing). The host
 * gives the history: the desktop page uses the hash, since it is served from
 * `kunkodo://app/`, which has only the one page.
 */
export const createAppRouter = (context: RouterContext, history: RouterHistory) =>
  createRouter({
    routeTree,
    history,
    context,
    defaultPreload: false
  })

export type AppRouter = ReturnType<typeof createAppRouter>

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter
  }
}
