import { useCanGoBack, useNavigate, useRouter } from "@tanstack/react-router"
import { Button } from "../components/ui/button.tsx"
import { Page } from "./Page.tsx"

/**
 * Any address the app has no page for. Going back returns to the page that led
 * here; when this is the first page, as when a notification or a link opened
 * it, there is none, and it goes Home instead.
 */
export function NotFoundPage() {
  const router = useRouter()
  const navigate = useNavigate()
  const canGoBack = useCanGoBack()
  return (
    <Page title="Nothing here" description="The app has no page at this address.">
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => (canGoBack ? router.history.back() : void navigate({ to: "/" }))}
        >
          Go back
        </Button>
      </div>
    </Page>
  )
}
