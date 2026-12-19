import type { MenuItemConstructorOptions } from "electron"
import { describe, expect, it } from "vitest"
import { menuIds, menuTemplate } from "./AppMenu.ts"

const items = (template: Array<MenuItemConstructorOptions>) =>
  template.flatMap((menu) => (Array.isArray(menu.submenu) ? menu.submenu : []))

describe("menuTemplate", () => {
  for (const platform of ["darwin", "linux", "win32"] as const)
    it(`has Stop Agent Manager, Start Agent Manager and Quit on ${platform}`, () => {
      const done: Array<string> = []
      const all = items(
        menuTemplate(
          platform,
          "Kunkodo",
          {
            stopAgentManager: () => done.push("stop"),
            startAgentManager: () => done.push("start"),
            quit: () => done.push("quit")
          },
          false
        )
      )
      const click = (predicate: (item: MenuItemConstructorOptions) => boolean) => {
        const action = all.find(predicate)?.click as (() => void) | undefined
        expect(action).toBeDefined()
        action?.()
      }
      click((item) => item.id === menuIds.stop)
      click((item) => item.id === menuIds.start)
      click((item) => item.accelerator === "CmdOrCtrl+Q")
      expect(done).toEqual(["stop", "start", "quit"])
    })

  it("keeps Developer Tools in development and omits them in a package", () => {
    const actions = {
      stopAgentManager: () => {},
      startAgentManager: () => {},
      quit: () => {}
    }
    const view = (packaged: boolean) =>
      menuTemplate("darwin", "Kunkodo", actions, packaged).find(
        (item) => item.role === "viewMenu" || item.label === "View"
      )
    expect(view(false)?.role).toBe("viewMenu")
    const packaged = view(true)
    expect(packaged?.role).not.toBe("viewMenu")
    expect(packaged?.submenu).toContainEqual({ role: "zoomIn" })
    expect(packaged?.submenu).not.toContainEqual({ role: "toggleDevTools" })
  })
})
