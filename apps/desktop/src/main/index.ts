import { NodeFileSystem } from "@effect/platform-node"
import { ensurePrivateDirectorySync } from "@kunkodo/data-directory"
import coordinatorPackage from "@kunkodo/workstream-coordinator/package.json" with { type: "json" }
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
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import { channels, isAppPage } from "../shared/channels.ts"
import { agentManagerUrlArgument } from "../shared/PreloadApi.ts"
import { AgentManagerProbe } from "./AgentManagerProbe.ts"
import { AgentManagerProcess } from "./AgentManagerProcess.ts"
import { menuTemplate } from "./AppMenu.ts"
import {
  allowJoinedCoordinator,
  appScheme,
  appSchemePrivileges,
  appUrl,
  devServerOrigin,
  proxyApp,
  serveApp
} from "./AppScheme.ts"
import { openCollectionStore } from "./CollectionStore.ts"
import { coordinatorMoveOutcome, makeCoordinatorMove } from "./CoordinatorMove.ts"
import { type CoordinatorSettings, readCoordinatorSettings } from "./CoordinatorSettings.ts"
import { DesktopConfig, unpacked } from "./DesktopConfig.ts"
import { fromAppOnly, registerDesktopIpc } from "./DesktopIpc.ts"
import { agentManagerPath, runShellWith, ShellProcesses } from "./LoginShellPath.ts"
import { noticesFor } from "./Notices.ts"
import { debuggingSwitchesToDrop } from "./RemoteDebugging.ts"
import { CoordinatorSupervisor, Supervisor } from "./Supervisor.ts"
import { TokenFile } from "./TokenFile.ts"

// The desktop app's main process: only what needs Node or the operating system
// (client decision 0002). This starts the two local services, serves the page,
// gives it their tokens, keeps the cache, and shows notifications and the badge.

app.setName("Kunkodo")

// Before `ready`, when Electron would start the DevTools listener.
for (const name of debuggingSwitchesToDrop(app.isPackaged, process.env))
  app.commandLine.removeSwitch(name)

// The built servers are copied beside this file, and unpacked beside app.asar.
const facts = {
  packaged: app.isPackaged,
  program: unpacked(join(import.meta.dirname, "../agent-manager/main.js")),
  bundledVersion: agentManagerPackage.version
}
const coordinatorConfig = DesktopConfig.layer(
  {
    packaged: app.isPackaged,
    program: unpacked(join(import.meta.dirname, "../workstream-coordinator/main.js")),
    bundledVersion: coordinatorPackage.version
  },
  "workstream-coordinator"
)

/** The account's shell, from the system's user database; none if it cannot be read. */
const accountShell = (): string | undefined => {
  try {
    return userInfo().shell ?? undefined
  } catch {
    return undefined
  }
}

// Opened from the Finder or a desktop launcher, the app has the system's
// minimal PATH, and so would the agents: the packaged app asks the login
// shell for the engineer's. Run from the repository, it was started from a
// terminal, which has it already. Windows has no such split.
// The login shell that is asked, and that can outlive its answer by a moment:
// ended as the app quits, so that it never outlives the app.
const shellProcesses = new ShellProcesses()
app.on("will-quit", () => shellProcesses.killAll())
process.once("exit", () => shellProcesses.killAll())

const agentManagerPathOf =
  app.isPackaged && process.platform !== "win32"
    ? agentManagerPath({
        run: runShellWith(spawn, shellProcesses),
        environment: process.env,
        accountShell: accountShell(),
        home: homedir(),
        platform: process.platform,
        timeout: "5 seconds"
      })
    : undefined

let settings: CoordinatorSettings = { type: "local" }
const joinedUrl = () => (settings.type === "team" ? settings.url : undefined)

const supervisorLayer = (path?: typeof agentManagerPathOf) =>
  Supervisor.layer.pipe(
    Layer.provide([
      AgentManagerProbe.layer,
      AgentManagerProcess.layerWith(spawn, {
        execPath: process.execPath,
        environment: process.env,
        platform: process.platform,
        bash: existsSync("/bin/bash") ? "/bin/bash" : undefined,
        path,
        joinedCoordinator: () => (settings.type === "team" ? settings : undefined)
      }),
      TokenFile.layer
    ]),
    Layer.provide(NodeFileSystem.layer)
  )

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    NodeFileSystem.layer,
    supervisorLayer(agentManagerPathOf).pipe(Layer.provideMerge(DesktopConfig.layer(facts))),
    CoordinatorSupervisor.layer.pipe(
      // These layers use the same implementation with another endpoint, token
      // directory, and process. Keep their memoized instances independent.
      Layer.provide(supervisorLayer().pipe(Layer.provide(coordinatorConfig), Layer.fresh))
    )
  )
)
const config = runtime.runSync(DesktopConfig)
const supervisor = runtime.runSync(Supervisor)
const coordinator = runtime.runSync(CoordinatorSupervisor)
const localUrl = `http://127.0.0.1:${config.coordinatorPort}`
const coordinatorAddress = () =>
  settings.type === "team"
    ? { url: settings.url, machineId: settings.machineId }
    : { url: localUrl }
const move = runtime.runSync(
  makeCoordinatorMove(
    config,
    supervisor,
    coordinator,
    () => settings,
    (target) => {
      settings = target
    }
  )
)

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

const changedCoordinator = () => {
  if (window !== undefined && !window.isDestroyed())
    window.webContents.send(channels.coordinatorChanged)
}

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
    // Below this a session's header and prompt box leave its transcript no room.
    minWidth: 720,
    minHeight: 520,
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

/** Every change of the Agent Manager's status, to the page. */
supervisor.status.subscribe(() => {
  if (window !== undefined && !window.isDestroyed()) {
    window.webContents.send(channels.agentManagerStatusChanged, supervisor.status.getSnapshot())
  }
})

coordinator.status.subscribe(() => {
  if (settings.type === "local" && window !== undefined && !window.isDestroyed()) {
    window.webContents.send(channels.coordinatorStatusChanged, coordinator.status.getSnapshot())
  }
})

/** The one way to start the Agent Manager again: the menu's, and the page's Start. */
const startAgentManager = () => runtime.runPromise(move.startManager)

/** The page's Start for the Workstream Coordinator, after it failed. */
const startCoordinator = () => runtime.runPromise(move.startLocal)

const setMenu = () =>
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        process.platform,
        app.getName(),
        {
          // Each says in the status what went wrong; only a bug gets here.
          stopAgentManager: () => void runtime.runPromise(move.stopManager).catch(console.error),
          startAgentManager: () => void startAgentManager().catch(console.error),
          quit: () => app.quit()
        },
        app.isPackaged
      )
    )
  )

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on("second-instance", show)

  void app.whenReady().then(async () => {
    try {
      settings = await runtime.runPromise(readCoordinatorSettings(config.desktopDir))
    } catch {
      dialog.showErrorBox("Kunkodo cannot start", "Its Coordinator settings could not be read.")
      app.quit()
      return
    }
    const serve =
      devServer === undefined
        ? serveApp(join(import.meta.dirname, "../renderer"))
        : proxyApp(devServer, (url, init) => net.fetch(url, init))
    protocol.handle(appScheme, allowJoinedCoordinator(serve, joinedUrl))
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
      coordinatorToken: (url) => runtime.runPromise(move.token(url)),
      coordinatorAddress: async () => coordinatorAddress(),
      joinCoordinator: (input) =>
        coordinatorMoveOutcome(runtime.runPromise(move.join(input)).then(changedCoordinator)),
      leaveCoordinator: () =>
        coordinatorMoveOutcome(runtime.runPromise(move.leave()).then(changedCoordinator)),
      localWorkstreams: () => coordinatorMoveOutcome(runtime.runPromise(move.list), true),
      importWorkstream: (id, transferId) =>
        coordinatorMoveOutcome(runtime.runPromise(move.importFromLocal(id, transferId))),
      coordinatorStatus: () =>
        settings.type === "local" ? coordinator.status.getSnapshot() : { state: "checking" },
      startAgentManager,
      startCoordinator,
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
    // Start checking both services before the page asks. Sessions can come
    // up independently while the Coordinator is slow or unavailable.
    if (settings.type === "local") runtime.runPromise(move.token(undefined)).catch(() => undefined)
    else runtime.runPromise(coordinator.stop).catch(() => undefined)
    runtime.runPromise(supervisor.token).catch(() => undefined)

    app.on("activate", show)
    app.on("before-quit", () => {
      quitting = true
    })
    // Both services keep running, including any active agents.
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
