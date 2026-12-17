import { NodeFileSystem } from "@effect/platform-node"
import { ensurePrivateDirectorySync } from "@kunkodo/data-directory"
import agentManagerPackage from "@kunkodo/agent-manager/package.json" with { type: "json" }
import { exposeElectronSQLitePersistence } from "@tanstack/electron-db-sqlite-persistence/main"
import { Effect, Layer, ManagedRuntime, Redacted } from "effect"
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  net,
  Notification,
  protocol,
  session,
  shell
} from "electron"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { channels, isAppPage } from "../shared/channels.ts"
import { agentManagerUrlArgument } from "../shared/PreloadApi.ts"
import { AgentManagerProbe } from "./AgentManagerProbe.ts"
import { AgentManagerProcess } from "./AgentManagerProcess.ts"
import { menuTemplate } from "./AppMenu.ts"
import {
  appScheme,
  appSchemePrivileges,
  appUrl,
  devServerOrigin,
  proxyApp,
  serveApp
} from "./AppScheme.ts"
import { openCollectionStore } from "./CollectionStore.ts"
import { DesktopConfig, unpacked } from "./DesktopConfig.ts"
import { fromAppOnly, registerDesktopIpc } from "./DesktopIpc.ts"
import { noticesFor } from "./Notices.ts"
import { Supervisor } from "./Supervisor.ts"
import { TokenFile } from "./TokenFile.ts"

// The desktop app's main process: only what needs Node or the operating system
// (client decision 0002). The page is the Agent Manager's only client; this
// starts the Agent Manager, serves the page, hands it the token, keeps its
// SQLite store, and shows notifications and the badge when it asks.

app.setName("Kunkodo")

// The built Agent Manager, copied beside this file by the build. In a package
// (step 9) it is unpacked from the archive, since Node cannot run it from there.
const program = unpacked(join(import.meta.dirname, "../agent-manager/main.js"))
const facts = {
  packaged: app.isPackaged,
  program,
  bundledVersion: agentManagerPackage.version
}

const runtime = ManagedRuntime.make(
  Supervisor.layer.pipe(
    Layer.provide([
      AgentManagerProbe.layer,
      AgentManagerProcess.layerWith(spawn, {
        execPath: process.execPath,
        environment: process.env,
        platform: process.platform,
        bash: existsSync("/bin/bash") ? "/bin/bash" : undefined
      }),
      TokenFile.layer
    ]),
    Layer.provide(NodeFileSystem.layer),
    Layer.provideMerge(DesktopConfig.layer(facts))
  )
)
const config = runtime.runSync(DesktopConfig)

// Electron's own data goes in the app's folder of the data root, next to the
// Agent Manager's, and follows KUNKODO_DATA_DIR with it. It holds the cached
// transcripts, so it is the engineer's alone, and never a link.
try {
  ensurePrivateDirectorySync(config.desktopDir)
} catch (error) {
  dialog.showErrorBox(
    "Kunkodo cannot start",
    error instanceof Error ? error.message : String(error)
  )
  app.exit(1)
}
app.setPath("userData", config.desktopDir)

protocol.registerSchemesAsPrivileged([appSchemePrivileges])

// electron-vite sets this in development, pointing at its dev server. Only a
// development build run from the repository takes it, and only that server:
// what it serves becomes the app's page, with the token. A build for
// production leaves the whole branch out.
const devServer =
  import.meta.env.DEV && !app.isPackaged
    ? devServerOrigin(process.env["ELECTRON_RENDERER_URL"])
    : undefined

let window: BrowserWindow | undefined
let quitting = false

const show = () => {
  if (window === undefined || window.isDestroyed()) createWindow()
  else {
    window.show()
    window.focus()
  }
}

function createWindow(): void {
  const created = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    title: "Kunkodo",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: [`${agentManagerUrlArgument}${config.url}`]
    }
  })
  window = created
  created.once("ready-to-show", () => created.show())
  // Closing hides it: the page keeps following the sessions, and can notify.
  // Quitting ends that until the app is opened again.
  created.on("close", (event) => {
    if (quitting) return
    event.preventDefault()
    created.hide()
  })
  // The page goes nowhere else, and opens nothing.
  created.webContents.on("will-navigate", (event, url) => {
    if (!isAppPage(url)) event.preventDefault()
  })
  created.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  void created.loadURL(appUrl)
}

const supervisor = runtime.runSync(Supervisor)

/** Every change of the Agent Manager's status, to the page. */
supervisor.status.subscribe(() => {
  if (window !== undefined && !window.isDestroyed()) {
    window.webContents.send(channels.agentManagerStatusChanged, supervisor.status.getSnapshot())
  }
})

const setMenu = () =>
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(process.platform, app.getName(), {
        // Each says in the status what went wrong; only a bug gets here.
        stopAgentManager: () => void runtime.runPromise(supervisor.stop).catch(console.error),
        startAgentManager: () => void runtime.runPromise(supervisor.start).catch(console.error),
        quit: () => app.quit()
      })
    )
  )

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on("second-instance", show)

  void app.whenReady().then(() => {
    protocol.handle(
      appScheme,
      devServer === undefined
        ? serveApp(join(import.meta.dirname, "../renderer"))
        : proxyApp(devServer, (url, init) => net.fetch(url, init))
    )
    // The page asks for nothing of the browser's: notifications come from here.
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) =>
      answer(false)
    )
    session.defaultSession.setPermissionCheckHandler(() => false)

    let store: ReturnType<typeof openCollectionStore>
    try {
      store = openCollectionStore(config.cacheFile)
    } catch (error) {
      dialog.showErrorBox(
        "Kunkodo cannot start",
        `The cache at ${config.cacheFile} cannot be opened or made again: ${error instanceof Error ? error.message : String(error)}`
      )
      app.quit()
      return
    }
    if (store.movedAside !== undefined) {
      console.warn(
        `The cache at ${config.cacheFile} was no database. It was moved to ${store.movedAside}, and a new one made.`
      )
    }
    const unexpose = exposeElectronSQLitePersistence({
      ipcMain: fromAppOnly(ipcMain),
      persistence: store.persistence,
      channel: channels.persistence
    })
    const unregister = registerDesktopIpc(ipcMain, {
      clientToken: () => runtime.runPromise(Effect.map(supervisor.token, Redacted.value)),
      status: () => supervisor.status.getSnapshot(),
      notify: noticesFor({
        windowFocused: () =>
          window !== undefined && !window.isDestroyed() && window.isVisible() && window.isFocused(),
        show: (content, onClick) => {
          if (!Notification.isSupported()) return
          const notice = new Notification(content)
          notice.on("click", onClick)
          notice.show()
        },
        open: (sessionId) => {
          show()
          // Only to the app's own window, and only an id the IPC checked.
          if (sessionId !== undefined && window !== undefined && !window.isDestroyed())
            window.webContents.send(channels.openSession, sessionId)
        }
      }),
      setBadge: (count) => {
        app.setBadgeCount(count)
      },
      openExternal: (url) => shell.openExternal(url),
      copyText: (text) => clipboard.writeText(text),
      pickFolder: async () => {
        const options = {
          title: "Choose the project's folder",
          properties: ["openDirectory" as const]
        }
        const owner = window !== undefined && !window.isDestroyed() ? window : undefined
        const { canceled, filePaths } = await (owner === undefined
          ? dialog.showOpenDialog(options)
          : dialog.showOpenDialog(owner, options))
        return canceled ? undefined : filePaths[0]
      }
    })

    setMenu()
    createWindow()
    // Look for the Agent Manager at once, before the page asks. What goes
    // wrong is in the status, which the page shows.
    runtime.runPromise(supervisor.token).catch(() => undefined)

    app.on("activate", show)
    app.on("before-quit", () => {
      quitting = true
    })
    // The Agent Manager keeps running, with its agents (client decision 0002).
    app.on("will-quit", () => {
      unregister()
      unexpose()
      store.close()
      void runtime.dispose()
    })
  })
}

// Hidden windows keep the app running; it ends only when it is quit.
app.on("window-all-closed", () => undefined)
