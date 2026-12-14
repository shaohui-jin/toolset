import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC,
  type NvmSnapshot,
  type PortProcess,
  type Result,
  type ToolsetApi,
  type UpdateState
} from '../shared/contract'

const toolset: ToolsetApi = {
  listPorts: (): Promise<Result<PortProcess[]>> => ipcRenderer.invoke(IPC.portsList),
  killProcess: (pid: number): Promise<Result<null>> => ipcRenderer.invoke(IPC.portsKill, pid),
  nvmSnapshot: (): Promise<Result<NvmSnapshot>> => ipcRenderer.invoke(IPC.nvmSnapshot),
  nvmAvailable: (): Promise<Result<string[]>> => ipcRenderer.invoke(IPC.nvmAvailable),
  nvmUse: (version: string): Promise<Result<string>> => ipcRenderer.invoke(IPC.nvmUse, version),
  nvmInstall: (version: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.nvmInstall, version),
  nvmUninstall: (version: string): Promise<Result<string>> =>
    ipcRenderer.invoke(IPC.nvmUninstall, version),
  onNvmOutput: (listener: (line: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, line: string): void => listener(line)
    ipcRenderer.on(IPC.nvmOutput, handler)
    return () => ipcRenderer.removeListener(IPC.nvmOutput, handler)
  },
  openNvmDownload: (): Promise<void> => ipcRenderer.invoke(IPC.nvmDownload),
  updateState: (): Promise<Result<UpdateState>> => ipcRenderer.invoke(IPC.updateState),
  updateCheck: (): Promise<Result<UpdateState>> => ipcRenderer.invoke(IPC.updateCheck),
  updateDownload: (): Promise<Result<UpdateState>> => ipcRenderer.invoke(IPC.updateDownload),
  updateInstall: (): Promise<Result<null>> => ipcRenderer.invoke(IPC.updateInstall),
  onUpdateState: (listener: (state: UpdateState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState): void => listener(state)
    ipcRenderer.on(IPC.updateChanged, handler)
    return () => ipcRenderer.removeListener(IPC.updateChanged, handler)
  },
  windowMinimize: (): Promise<void> => ipcRenderer.invoke(IPC.windowMinimize),
  windowToggleMaximize: (): Promise<void> => ipcRenderer.invoke(IPC.windowToggleMaximize),
  windowClose: (): Promise<void> => ipcRenderer.invoke(IPC.windowClose),
  onWindowMaximized: (listener: (maximized: boolean) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean): void =>
      listener(maximized)
    ipcRenderer.on(IPC.windowMaximized, handler)
    return () => ipcRenderer.removeListener(IPC.windowMaximized, handler)
  }
}

contextBridge.exposeInMainWorld('toolset', toolset)
