import { useEffect, useRef, useState } from "react"
import { Button } from "../ui/button.tsx"

/** Copies a value to the clipboard through the host, and says so. */
export function CopyButton({
  label,
  value,
  onCopy
}: {
  /** What it copies, for a screen reader: "Copy the code". */
  readonly label: string
  readonly value: string
  readonly onCopy: (text: string) => Promise<void>
}) {
  const [state, setState] = useState<"copied" | "failed">()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const copy = async () => {
    try {
      await onCopy(value)
      if (mounted.current) setState("copied")
    } catch {
      if (mounted.current) setState("failed")
    }
  }
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="xs"
        aria-label={label}
        onClick={() => void copy()}
      >
        Copy
      </Button>
      <span role="status" className="text-xs text-muted-foreground">
        {state === "copied" ? "Copied." : state === "failed" ? "Could not copy it." : null}
      </span>
    </>
  )
}
