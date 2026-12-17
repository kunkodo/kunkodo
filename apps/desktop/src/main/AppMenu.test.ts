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
        menuTemplate(platform, "Kunkodo", {
          stopAgentManager: () => done.push("stop"),
          startAgentManager: () => done.push("start"),
          quit: () => done.push("quit")
        })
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
})
