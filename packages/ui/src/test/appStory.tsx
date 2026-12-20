import type { Parameters as StoryParameters, StoryContext } from "@storybook/react-vite"
import { createMemoryHistory } from "@tanstack/react-router"
import { App } from "../App.tsx"
import { fakeChat, fakeClient, fakeHost, type FakeClientOptions } from "./fakeClient.ts"
import { loadLazyRoutes } from "./preload.ts"

/** A session's fake chat, with what a story does to it: as `fakeChat` makes it. */
export type FakeChatControls = ReturnType<typeof fakeChat>

/** What a whole-app story sets in `parameters.app`; a test overrides parts. */
export interface AppParameters {
  /** Where the app opens; or several paths, the last open, the others behind it. */
  readonly path: string | readonly [string, ...string[]]
  /** The fake client's options, made afresh for each render. */
  readonly client?: () => FakeClientOptions
  /** Sessions' chats by session id, made afresh for each render; the others get an empty one. */
  readonly chats?: () => Readonly<Record<string, FakeChatControls>>
  /** The desktop host's arguments: its Agent Manager, and what else it offers. */
  readonly host?: Parameters<typeof fakeHost>
}

const loadApp = ({ path, client = () => ({}), chats: makeChats, host = [] }: AppParameters) => {
  const options = client()
  const chats = makeChats?.() ?? {}
  const fake = fakeClient({
    ...options,
    chats: {
      ...options.chats,
      ...Object.fromEntries(Object.entries(chats).map(([id, { chat }]) => [id, chat]))
    }
  })
  const desktop = fakeHost(...host)
  return {
    ...fake,
    chats,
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
    loadLazyRoutes,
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
