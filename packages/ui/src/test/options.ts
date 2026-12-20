import { waitFor, within } from "storybook/test"

/**
 * The option named `name` of the select list that is open, once it takes
 * pointer events. Base UI keeps a list that is closing mounted for its exit
 * animation, with `pointer-events: none` (`SelectPositioner`'s
 * `inert: !open`), so an option found just as one list closes and another
 * opens can be the closing one, which a click cannot reach.
 */
export const findOption = (from: Element, name: string | RegExp): Promise<HTMLElement> =>
  waitFor(() => {
    const view = from.ownerDocument.defaultView!
    const option = within(from.ownerDocument.body)
      .queryAllByRole("option", { name })
      .find((candidate) => view.getComputedStyle(candidate).pointerEvents !== "none")
    if (option === undefined) throw new Error(`No option ${String(name)} takes pointer events yet.`)
    return option
  })
