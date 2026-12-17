import { Link } from "@tanstack/react-router"
import { Page } from "./Page.tsx"

/** Any address the app has no page for. */
export function NotFoundPage() {
  return (
    <Page title="Nothing here" description="The app has no page at this address.">
      <p className="text-sm">
        <Link to="/" className="underline underline-offset-2">
          Back to the start
        </Link>
      </p>
    </Page>
  )
}
