import { MoreHorizontal } from "lucide-react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { buttonVariants } from "./button.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "./dropdown-menu.tsx"

/** A decision's menu, as the workstream page has it. */
function DecisionMenu({ onSupersede }: { readonly onSupersede: () => void }) {
  return (
    <div className="flex justify-center p-8">
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="More for this decision"
          className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onClick={onSupersede}>Supersede…</DropdownMenuItem>
          <DropdownMenuItem disabled>Flag for review</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

const meta = preview.meta({
  component: DecisionMenu,
  args: { onSupersede: fn() }
})

/** The trigger, at rest. */
export const Closed = meta.story({})

/** Open: its items, one of them disabled. */
export const Open = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "More for this decision" }))
    await within(canvasElement.ownerDocument.body).findByRole("menuitem", { name: "Supersede…" })
  }
})

Open.test(
  "choosing an item runs it and closes the menu",
  noSnapshot,
  async ({ args, canvasElement, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(page.getByRole("menuitem", { name: "Supersede…" }))
    await expect(args.onSupersede).toHaveBeenCalledOnce()
    await waitFor(() => expect(page.queryByRole("menu")).toBeNull())
  }
)
