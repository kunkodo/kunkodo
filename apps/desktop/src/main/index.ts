import { app, BrowserWindow } from "electron"
import { join } from "node:path"

// The desktop shell. For now it only opens the window. Starting the local
// Agent Manager (and a solo Coordinator) from here comes later, as do
// installers, signing and updates (epic 2).

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true
    }
  })

  // electron-vite sets this in development, pointing at its dev server.
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"]
  if (devServerUrl !== undefined) {
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(join(import.meta.dirname, "../renderer/index.html"))
  }
}

void app.whenReady().then(() => {
  createWindow()
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit()
})
