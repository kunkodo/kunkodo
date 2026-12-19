// Electron's ipcMain, as far as the main process uses it. Only the tests import this.
import type { IpcEvent, IpcMainLike } from "../main/DesktopIpc.ts"

type Listener = (event: IpcEvent, ...args: Array<unknown>) => unknown

const eventFrom = (url: string): IpcEvent => ({ senderFrame: { url } })

export const fakeIpcMain = () => {
  const handlers = new Map<string, Listener>()
  const listeners = new Map<string, Array<Listener>>()
  const ipc: IpcMainLike = {
    handle: (channel, listener) => {
      if (handlers.has(channel)) throw new Error(`A second handler for ${channel}`)
      handlers.set(channel, listener)
    },
    removeHandler: (channel) => {
      handlers.delete(channel)
    },
    on: (channel, listener) => {
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
    },
    removeAllListeners: (channel) => {
      listeners.delete(channel)
    }
  }
  return {
    ipc,
    /** As `ipcRenderer.invoke` from a page at `url`. */
    invoke: (url: string, channel: string, ...args: Array<unknown>) => {
      const handler = handlers.get(channel)
      if (handler === undefined) return Promise.reject(new Error(`No handler for ${channel}`))
      return Promise.resolve().then(() => handler(eventFrom(url), ...args))
    },
    /** As `ipcRenderer.send` from a page at `url`. */
    send: (url: string, channel: string, ...args: Array<unknown>) => {
      for (const listener of listeners.get(channel) ?? []) listener(eventFrom(url), ...args)
    },
    channels: () => [...handlers.keys(), ...listeners.keys()]
  }
}
