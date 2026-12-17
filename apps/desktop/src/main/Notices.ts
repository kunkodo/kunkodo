import type { Notice } from "@kunkodo/ui"

/** What showing notices needs of Electron, so that tests can fake it. */
export interface NoticeHost {
  /** Whether the app's window is shown and has focus. */
  readonly windowFocused: () => boolean
  /** Shows a notice of the operating system's, calling `onClick` when it is clicked. */
  readonly show: (
    notice: { readonly title: string; readonly body: string },
    onClick: () => void
  ) => void
  /** Shows the window, and has the page open the session when there is one. */
  readonly open: (sessionId: string | undefined) => void
}

/**
 * The page's `notify`. The main process decides whether to show it, by its
 * own window's focus: the page cannot tell a hidden or unfocused window
 * reliably (Playwright, for one, emulates focus). A notice that is clicked
 * opens its session.
 */
export const noticesFor =
  (host: NoticeHost) =>
  (notice: Notice): void => {
    if (host.windowFocused()) return
    host.show({ title: notice.title, body: notice.body }, () => host.open(notice.sessionId))
  }
