import type { ReactNode } from "react"

/**
 * The parts of a session's page, one above the other: the header, bounded,
 * then the transcript, which keeps at least a few lines in a small window,
 * then the rest. The page scrolls when even that does not fit.
 */
export function SessionLayout({
  header,
  status,
  transcript,
  footer
}: {
  readonly header: ReactNode
  readonly status?: ReactNode
  readonly transcript: ReactNode
  readonly footer: ReactNode
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      {status}
      {/* 200px: 160 for reading, and the transcript's row of controls (37px). */}
      <div data-slot="session-transcript" className="flex min-h-50 flex-1 flex-col">
        {transcript}
      </div>
      {footer}
    </div>
  )
}
