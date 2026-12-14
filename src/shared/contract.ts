export type Result<T> = { ok: true; data: T } | { ok: false; error: string }

export interface PortProcess {
  pid: number
  name: string
  exePath: string
  addresses: string[]
  ports: number[]
}

export interface NvmInstalled {
  version: string
  current: boolean
}

export interface NvmSnapshot {
  exePath: string | null
  root: string | null
  symlink: string | null
  mirror: string | null
  current: string | null
  installed: NvmInstalled[]
}

/**
 * 更新的阶段。界面按它决定按钮文案：
 * idle 可检查、checking 转圈、available 可下载、downloading 带百分比、
 * downloaded 可重启安装、up-to-date 已最新、unsupported 开发模式、error 可重试。
 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'unsupported'
  | 'error'

export interface UpdateState {
  phase: UpdatePhase
  /** 当前运行版本 */
  version: string
  /** 远端最新版本，未查到为 null */
  latest: string | null
  /** 下载进度 0-100，只在 downloading / downloaded 时有值 */
  percent: number | null
  /** 出错原因或提示语 */
  message: string | null
}

export interface ToolsetApi {
  listPorts: () => Promise<Result<PortProcess[]>>
  killProcess: (pid: number) => Promise<Result<null>>
  nvmSnapshot: () => Promise<Result<NvmSnapshot>>
  nvmAvailable: () => Promise<Result<string[]>>
  nvmUse: (version: string) => Promise<Result<string>>
  nvmInstall: (version: string) => Promise<Result<string>>
  nvmUninstall: (version: string) => Promise<Result<string>>
  onNvmOutput: (listener: (line: string) => void) => () => void
  openNvmDownload: () => Promise<void>
  updateState: () => Promise<Result<UpdateState>>
  updateCheck: () => Promise<Result<UpdateState>>
  updateDownload: () => Promise<Result<UpdateState>>
  updateInstall: () => Promise<Result<null>>
  onUpdateState: (listener: (state: UpdateState) => void) => () => void
  windowMinimize: () => Promise<void>
  windowToggleMaximize: () => Promise<void>
  windowClose: () => Promise<void>
  onWindowMaximized: (listener: (maximized: boolean) => void) => () => void
}

export const IPC = {
  portsList: 'ports:list',
  portsKill: 'ports:kill',
  nvmSnapshot: 'nvm:snapshot',
  nvmAvailable: 'nvm:available',
  nvmUse: 'nvm:use',
  nvmInstall: 'nvm:install',
  nvmUninstall: 'nvm:uninstall',
  nvmOutput: 'nvm:output',
  nvmDownload: 'nvm:download',
  updateState: 'update:state',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateChanged: 'update:changed',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowMaximized: 'window:maximized'
} as const
