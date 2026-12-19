// The elements in which the Agent Manager hands an agent text that others
// wrote: an event (decision-review 0006), or what a checker is given to check
// (0003). One element per text: its open tag, a blank line, the text escaped,
// a blank line, its close tag. No CDATA: escaping alone keeps the text from
// closing the element, whatever it holds.

/** `&` first, so that what the others become is not escaped again. */
export const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** In an attribute, which is quoted with `"`, that is escaped too. */
export const escapeAttribute = (text: string) => escapeText(text).replaceAll('"', "&quot;")

/**
 * One element, its body escaped. Attributes are written in the order given,
 * and one that is undefined is left out.
 */
export const element = (
  name: string,
  attributes: Readonly<Record<string, string | undefined>>,
  body: string
) => {
  const written = Object.entries(attributes)
    .flatMap(([key, value]) => (value === undefined ? [] : [` ${key}="${escapeAttribute(value)}"`]))
    .join("")
  return `<${name}${written}>\n\n${escapeText(body)}\n\n</${name}>`
}
