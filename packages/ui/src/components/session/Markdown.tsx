import { isValidElement } from "react"
import {
  Streamdown,
  defaultComponents,
  useIsCodeFenceIncomplete,
  type Components,
  type LinkSafetyConfig
} from "streamdown/core"
import { chatCode, codeThemes, codeWithinLimit, supportsLanguage } from "../../lib/highlighting.ts"
import { MarkdownLink } from "./MarkdownLink.tsx"

const plugins = { code: chatCode }
const Code = defaultComponents.code

const Fence: NonNullable<Components["code"]> = (props) => {
  const incomplete = useIsCodeFenceIncomplete()
  if (!("data-block" in props)) return <Code {...props} />
  const children = props.children
  const value = isValidElement<{ children?: unknown }>(children)
    ? children.props.children
    : children
  const source = typeof value === "string" ? value : ""
  const language = /(?:^|\s)language-([^\s]+)/.exec(props.className ?? "")?.[1]
  if (incomplete || !language || !supportsLanguage(language) || !codeWithinLimit(source)) {
    return (
      <pre
        data-streamdown="code-block-body"
        role="group"
        aria-label="Code block"
        tabIndex={0}
        className="max-h-[400px] overflow-auto rounded-md border bg-background p-4 text-sm"
      >
        <code>{source}</code>
      </pre>
    )
  }
  // A labelled box the keyboard can scroll: a group, not a landmark, since a
  // transcript can hold many.
  return <Code {...props} role="group" tabIndex={0} aria-label="Code block" />
}

const components: Components = { code: Fence }
const disallowedElements = ["img"]
const linkSafety: LinkSafetyConfig = {
  enabled: true,
  renderModal: (props) => <MarkdownLink key={props.url} {...props} />
}

/** Keep the renderer's links inside the scheme set the desktop can open. */
function webLink(input: string, key: string) {
  if (key !== "href" || !/^https?:\/\//i.test(input) || input.length > 2081) return undefined
  try {
    const url = new URL(input)
    return !url.username && !url.password && url.href.length <= 2081 ? url.href : undefined
  } catch {
    return undefined
  }
}

export function Markdown({
  text,
  streaming = false
}: {
  readonly text: string
  readonly streaming?: boolean
}) {
  return (
    <Streamdown
      className="session-markdown min-w-0 text-sm wrap-anywhere"
      mode={streaming ? "streaming" : "static"}
      isAnimating={streaming}
      plugins={plugins}
      shikiTheme={codeThemes}
      components={components}
      controls={false}
      linkSafety={linkSafety}
      urlTransform={webLink}
      skipHtml
      disallowedElements={disallowedElements}
    >
      {text}
    </Streamdown>
  )
}
