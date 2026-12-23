// Story loaders for what the app loads on first use: the pages the router
// loads lazily, the patch view and Shiki's grammars. Each is a module, or a
// grammar, fetched and compiled the first time it is used, which on a busy
// machine takes longer than a story waits for what it renders. Loaded before
// the story renders, it is there when the story asks for it; the story still
// waits for the rendered content and the highlighting.
import { highlighterFor } from "../lib/highlighting.ts"

/** Shiki's grammars for `languages`, which the highlighter loads on first use. */
export const loadGrammars =
  (...languages: ReadonlyArray<string>) =>
  async (): Promise<void> => {
    await Promise.all(languages.map(highlighterFor))
  }

/**
 * The patch view, which `ToolCard` loads lazily with `@pierre/diffs`, and the
 * grammar of the fixtures' patch, which changes a `.ts` file.
 */
export const loadPatch = async (): Promise<void> => {
  await Promise.all([import("../components/session/Patch.tsx"), highlighterFor("typescript")])
}

/** The pages the router loads lazily: a session's, a workstream's and the inbox. */
export const loadLazyRoutes = async (): Promise<void> => {
  await Promise.all([
    import("../pages/SessionPage.tsx"),
    import("../pages/WorkstreamPage.tsx"),
    import("../pages/InboxPage.tsx"),
    import("../pages/WorkflowsPage.tsx"),
    import("../pages/WorkflowRunPage.tsx")
  ])
}
