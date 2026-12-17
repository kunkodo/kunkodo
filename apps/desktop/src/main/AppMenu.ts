import type { MenuItemConstructorOptions } from "electron"

export interface MenuActions {
  readonly stopAgentManager: () => void
  readonly startAgentManager: () => void
  readonly quit: () => void
}

export const menuIds = { stop: "stop-agent-manager", start: "start-agent-manager" } as const

/**
 * The app's menu. Quitting leaves the Agent Manager running, with its agents
 * (client decision 0002); Stop Agent Manager is how to end it, and Start
 * Agent Manager brings it back.
 */
export const menuTemplate = (
  platform: NodeJS.Platform,
  appName: string,
  actions: MenuActions,
  packaged: boolean
): Array<MenuItemConstructorOptions> => {
  const agentManager: Array<MenuItemConstructorOptions> = [
    { id: menuIds.stop, label: "Stop Agent Manager", click: actions.stopAgentManager },
    { id: menuIds.start, label: "Start Agent Manager", click: actions.startAgentManager }
  ]
  const quit: MenuItemConstructorOptions = {
    label: platform === "darwin" ? `Quit ${appName}` : "Quit",
    accelerator: "CmdOrCtrl+Q",
    click: actions.quit
  }
  const first: MenuItemConstructorOptions =
    platform === "darwin"
      ? {
          label: appName,
          submenu: [
            { role: "about" },
            { type: "separator" },
            ...agentManager,
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            quit
          ]
        }
      : {
          label: "File",
          submenu: [...agentManager, { type: "separator" }, { role: "close" }, quit]
        }
  const view: MenuItemConstructorOptions = packaged
    ? {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" }
        ]
      }
    : { role: "viewMenu" }
  return [first, { role: "editMenu" }, view, { role: "windowMenu" }]
}
