import type { ReactNode } from "react"
import { useDefaultLayout } from "react-resizable-panels"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "../ui/resizable.tsx"

export interface ShellLayoutProps {
  readonly sidebar: ReactNode
  readonly children: ReactNode
}

/**
 * The window: a resizable sidebar beside the main area. The sidebar's width
 * is kept in the page's storage between launches.
 */
export function ShellLayout({ sidebar, children }: ShellLayoutProps) {
  const layout = useDefaultLayout({ id: "kunkodo-shell", onlySaveAfterUserInteractions: true })
  return (
    <div className="h-svh">
      <ResizablePanelGroup
        id="kunkodo-shell"
        orientation="horizontal"
        defaultLayout={layout.defaultLayout}
        onLayoutChanged={layout.onLayoutChanged}
      >
        <ResizablePanel id="sidebar" defaultSize={260} minSize={200} maxSize="45%">
          <aside aria-label="Projects and sessions" className="h-full">
            {sidebar}
          </aside>
        </ResizablePanel>
        <ResizableHandle aria-label="Resize the sidebar" />
        <ResizablePanel id="main">
          <main className="h-full overflow-y-auto">{children}</main>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
