import type { Parameters as StoryParameters, StoryContext } from "@storybook/react-vite"
import { createMemoryHistory } from "@tanstack/react-router"
import { App } from "../App.tsx"
import { fakeClient, fakeHost, type FakeClientOptions } from "./fakeClient.ts"

/** What a whole-app story sets in `parameters.app`; a test overrides parts. */
export interface AppParameters {
  /** Where the app opens; or several paths, the last open, the others behind it. */
  readonly path: string | readonly [string, ...string[]]
  /** The fake client's options, made afresh for each render. */
  readonly client?: () => FakeClientOptions
  /** The desktop host's arguments: its Agent Manager, and what else it offers. */
  readonly host?: Parameters<typeof fakeHost>
}

const loadApp = ({ path, client = () => ({}), host = [] }: AppParameters) => {
  const fake = fakeClient(client())
  const desktop = fakeHost(...host)
  return {
    ...fake,
    host: desktop,
    element: (
      <App
        config={desktop.config}
        client={fake.client}
        history={createMemoryHistory({
          initialEntries: typeof path === "string" ? [path] : [...path]
        })}
      />
    )
  }
}

export type LoadedApp = ReturnType<typeof loadApp>

/**
 * A story of the whole app over a fake client and host. The loader makes them
 * afresh for each render, so each story and test gets its own, and `play`
 * reaches them through `loadedApp(context.loaded)`.
 */
export const appStory = {
  loaders: [
    ({ parameters }: { parameters: StoryParameters }) => ({
      app: loadApp(parameters["app"] as AppParameters)
    })
  ],
  // Optional parameters, so that a story of `App` needs none of its props as args.
  render: (_args?: unknown, context?: Pick<StoryContext, "loaded">) =>
    loadedApp(context?.loaded ?? {}).element
}

/** The client and host the loader made for this render. */
export const loadedApp = (loaded: StoryContext["loaded"]): LoadedApp => {
  const app: unknown = loaded["app"]
  if (app === undefined) throw new Error("The story has no `appStory` loader.")
  return app as LoadedApp
}
