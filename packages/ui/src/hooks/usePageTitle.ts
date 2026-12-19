import { useEffect } from "react"

/** The window's title for a page: what the page is, then the app. */
export const pageTitle = (title: string): string => `${title} · Kunkodo`

/** Sets the document's title while the page is shown. */
export const usePageTitle = (title: string) => {
  useEffect(() => {
    document.title = pageTitle(title)
  }, [title])
}
