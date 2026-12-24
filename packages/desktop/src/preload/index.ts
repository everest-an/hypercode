import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron"
import type { HypercodePairingCode } from "./types"
import {
  DragCancelEvent,
  IpcTransportPort,
  WindowSnapshotChannel,
  storageSnapshotNames,
  type WindowSnapshot,
} from "../shared/ipc-transport"
import { windowBootstrapFromArguments } from "../shared/window-bootstrap"

ipcRenderer.on(IpcTransportPort, (event) => {
  const port = event.ports[0]

  if (port) window.postMessage(IpcTransportPort, "*", [port])
})

ipcRenderer.on(DragCancelEvent, () => window.dispatchEvent(new Event(DragCancelEvent)))

const bootstrap = windowBootstrapFromArguments(process.argv)

// Asked before the page runs, so the stores the shell reads are hydrated on the first render.
const snapshot: Promise<WindowSnapshot> = ipcRenderer
  .invoke(WindowSnapshotChannel, storageSnapshotNames(bootstrap.id))
  .catch(() => ({ storage: {} }))

contextBridge.exposeInMainWorld("electron", {
  windowID: bootstrap.id,
  bootstrap,
  storageSnapshot: snapshot.then((snapshot) => snapshot.storage),
  plugins: snapshot.then((snapshot) => snapshot.plugins),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  license: {
    getStatus: () => ipcRenderer.invoke("hypercode-license-status"),
    activate: (key: string) => ipcRenderer.invoke("hypercode-license-activate", key),
    clear: () => ipcRenderer.invoke("hypercode-license-clear"),
  },
  gateway: {
    connect: () => ipcRenderer.invoke("hypercode-gateway-connect"),
    cancel: () => ipcRenderer.invoke("hypercode-gateway-cancel"),
    balance: (options?: { detail?: boolean }) => ipcRenderer.invoke("hypercode-gateway-balance", options),
    onCode: (listener: (code: HypercodePairingCode) => void) => {
      const onCode = (_event: IpcRendererEvent, code: HypercodePairingCode) => listener(code)
      ipcRenderer.on("hypercode-gateway-code", onCode)

      return () => ipcRenderer.removeListener("hypercode-gateway-code", onCode)
    },
  },
  openExternal: (url: string) => ipcRenderer.invoke("hypercode-open-external", url),
})
