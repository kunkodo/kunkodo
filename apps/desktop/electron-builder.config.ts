import type { Configuration } from "electron-builder"

// The packaged app: `pnpm --filter @kunkodo/desktop package` (client decision
// 0001: an unsigned macOS build, and a Linux build in CI). Its name and
// version come from this package's `package.json`.
export default {
  appId: "dev.kunkodo.desktop",
  productName: "Kunkodo",
  copyright: "Copyright © Kunkodo contributors",
  directories: { output: "dist" },
  // `out/` is the whole app: electron-vite bundles everything but Electron
  // (`externalizeDeps: false`), so no `node_modules` goes in.
  files: ["out/**/*", "!node_modules/**/*"],
  asar: true,
  // Both services run as their own processes, on Electron's binary as plain
  // Node (`ELECTRON_RUN_AS_NODE`), which cannot run a file inside the archive.
  // `index.ts` looks for it in `app.asar.unpacked`.
  asarUnpack: ["out/agent-manager/**/*", "out/workstream-coordinator/**/*"],
  // Nothing is native: the cache is on Electron's built-in `node:sqlite`.
  npmRebuild: false,
  electronFuses: {
    // On: the Agent Manager is Electron's binary run as Node.
    runAsNode: true,
    // Off: nothing respects NODE_OPTIONS (or NODE_EXTRA_CA_CERTS), so the
    // environment cannot inject code into the main process or the Agent
    // Manager. Neither needs it; the agents run their own binaries.
    enableNodeOptionsEnvironmentVariable: false,
    // Off: no `--inspect` or SIGUSR1 debugger in the main process, which holds
    // the token. The packaged-app test drives the page over Chromium's
    // DevTools protocol instead.
    enableNodeCliInspectArguments: false,
    // On: the app's code loads only from `app.asar`, and on macOS that archive
    // is checked against the hash in Info.plist.
    onlyLoadAppFromAsar: true,
    enableEmbeddedAsarIntegrityValidation: true,
    // Off: the page is served from `kunkodo://app`, never from `file://`.
    grantFileProtocolExtraPrivileges: false,
    // Left off: the app keeps no cookies (the page proves the token over the
    // WebSocket), and on macOS it would put a key in the login keychain that an
    // unsigned app is asked about again after every build.
    enableCookieEncryption: false,
    // Unsigned, so flipping the fuses must leave a valid ad-hoc signature,
    // without which Apple silicon will not run the binary.
    resetAdHocDarwinSignature: true
  },
  mac: {
    // A zip of `Kunkodo.app`, for the host's architecture.
    target: "zip",
    artifactName: "${productName}-${version}-mac-${arch}.${ext}",
    category: "public.app-category.developer-tools",
    // Unsigned (client decision 0001). `null` skips signing outright; "-" (ad
    // hoc) would first search the keychain for any identity whose name
    // contains "-". The package script also sets CSC_IDENTITY_AUTO_DISCOVERY.
    identity: null,
    hardenedRuntime: false,
    notarize: false
  },
  linux: {
    // A tarball of the app's folder: it needs no tools beyond Electron's own
    // download, and runs without FUSE, unlike an AppImage.
    target: "tar.gz",
    artifactName: "${productName}-${version}-linux-${arch}.${ext}",
    category: "Development",
    executableName: "kunkodo"
  },
  publish: null
} satisfies Configuration
