import { type FocusEvent, type RefObject, useEffect, useRef, useState } from "react"

/**
 * Keeps the keyboard in a group whose rows can go, such as a removal or a
 * dismissal that the feed confirms: when the focused row goes, the keyboard
 * moves to the action (last button) of the row now in its place, or the
 * nearest row after or before it that has one, else to `home`, else to the group itself, which has
 * `tabIndex={-1}`, never to the page's body. Rows are `[data-row]` children
 * of a `[data-rows]` list. `holding` says the group had the keyboard when it
 * was lost, so a group that would now be empty can stay to keep it.
 */
export const useFocusFallback = (
  root: RefObject<HTMLElement | null>,
  home?: () => HTMLElement | null | undefined
) => {
  const last = useRef<{ readonly list: string; readonly index: number } | undefined>(undefined)
  const [holding, setHolding] = useState(false)
  useEffect(() => {
    const element = root.current
    if (element === null || !holding) return
    const document = element.ownerDocument
    if (document.activeElement !== document.body) return
    const place = last.current
    const rows =
      place === undefined
        ? []
        : [...element.querySelectorAll<HTMLElement>(`[data-rows="${place.list}"] > [data-row]`)]
    // The row now in its place, then those after it, then those before.
    const from = Math.min(place?.index ?? 0, rows.length)
    const order = [...rows.slice(from), ...rows.slice(0, from).toReversed()]
    // Prefer the last action in each row. An action can be disabled or inside
    // a closed review, so try the other buttons before falling back to the group.
    const buttons = order.flatMap((row) => [...row.querySelectorAll("button")].toReversed())
    for (const button of buttons) {
      button.focus()
      if (document.activeElement === button) return
    }
    const target = home?.() ?? element
    target.focus()
  })
  return {
    holding,
    onFocus: (event: FocusEvent<HTMLElement>) => {
      setHolding(true)
      const row = (event.target as HTMLElement).closest<HTMLElement>("[data-row]")
      const list = row?.parentElement
      last.current =
        row && list?.dataset["rows"] !== undefined
          ? { list: list.dataset["rows"], index: [...list.children].indexOf(row) }
          : undefined
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      // Moved elsewhere on purpose, not lost with a row that went.
      const inside =
        event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
      if (!inside && (event.relatedTarget !== null || (event.target as Element).isConnected)) {
        last.current = undefined
        setHolding(false)
      }
    }
  }
}
