import { app } from 'electron'
import { createRequire } from 'node:module'
import type { UpdateState } from '../shared/contract'

/**
 * 自动更新：electron-updater + GitHub Releases。
 *
 * 只在打包后的应用里工作。开发模式下 app.isPackaged 为 false，electron-updater
 * 找不到 update.yml 会直接报错，所以这里先短路成 unsupported，让界面能说明
 * 「开发模式不检查更新」，而不是抛一个看不懂的错。
 *
 * 下载手动触发：autoDownload = false。用户看到「有更新」的按钮，点下去才开始下载，
 * 进度通过 download-progress 回流到界面。
 */

type UpdaterLike = {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  on: (event: string, listener: (...args: unknown[]) => void) => void
  checkForUpdates: () => Promise<unknown>
  downloadUpdate: () => Promise<unknown>
  quitAndInstall: () => void
}

/*
 * 打包器（electron-vite/rollup 的 CJS 桥接）自己会声明一个 `require`，
 * 这里不能再用同名变量，否则 ESM 下会报 "Identifier 'require' has already been declared"。
 * 换成本地名字，只用于懒加载 electron-updater。
 */
const nodeRequire = createRequire(import.meta.url)

let state: UpdateState = {
  phase: app.isPackaged ? 'idle' : 'unsupported',
  version: app.getVersion(),
  latest: null,
  percent: null,
  message: app.isPackaged ? null : '开发模式不检查更新，装成正式版本后才会生效。'
}

let updater: UpdaterLike | null = null
let busy = false
let listeners: ((next: UpdateState) => void)[] = []

export function onStateChange(listener: (next: UpdateState) => void): () => void {
  listeners.push(listener)
  return () => {
    listeners = listeners.filter((item) => item !== listener)
  }
}

function setState(patch: Partial<UpdateState>): UpdateState {
  state = { ...state, ...patch }
  for (const listener of listeners) listener(state)
  return state
}

export function getState(): UpdateState {
  return state
}

/**
 * 把 electron-updater 的原始报错翻成人话。
 *
 * 没有发布过 Release 时它报的是 404 / 找不到 latest.yml，这不是故障，
 * 只是「暂时没有可更新的版本」，不该在界面上一副出错的样子。
 */
function explainError(message: string): { phase: UpdateState['phase']; text: string } {
  const noRelease = /404|Cannot find|latest\.yml|HttpError|net::/i.test(message)
  if (noRelease) {
    return {
      phase: 'idle',
      text: '还没有已发布的版本。打一个更高的版本号并跑发布流水线后，这里会出现「有新版本」。'
    }
  }
  return { phase: 'error', text: message }
}

function handleFailure(raw: string): void {
  const { phase, text } = explainError(raw)
  setState({ phase, percent: null, message: text })
  busy = false
}

/** 懒加载并接线。第一次检查/下载时才 require，开发模式下不加载这个包。 */
function ensureUpdater(): UpdaterLike | null {
  if (!app.isPackaged) return null
  if (updater) return updater

  let autoUpdater: UpdaterLike
  try {
    ;({ autoUpdater } = nodeRequire('electron-updater') as { autoUpdater: UpdaterLike })
  } catch (error) {
    setState({
      phase: 'error',
      message: `更新模块加载失败：${error instanceof Error ? error.message : String(error)}`
    })
    return null
  }

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false

  autoUpdater.on('checking-for-update', () => {
    setState({ phase: 'checking', message: null, percent: null })
  })

  autoUpdater.on('update-available', (...args) => {
    const info = args[0] as { version?: string } | undefined
    setState({
      phase: 'available',
      latest: typeof info?.version === 'string' ? info.version : state.latest,
      percent: null,
      message: null
    })
  })

  autoUpdater.on('update-not-available', (...args) => {
    const info = args[0] as { version?: string } | undefined
    setState({
      phase: 'up-to-date',
      latest: typeof info?.version === 'string' ? info.version : state.version,
      percent: null,
      message: null
    })
  })

  autoUpdater.on('download-progress', (...args) => {
    const info = args[0] as { percent?: number } | undefined
    const percent =
      typeof info?.percent === 'number' ? Math.max(0, Math.min(100, info.percent)) : null
    setState({ phase: 'downloading', percent, message: null })
  })

  autoUpdater.on('update-downloaded', (...args) => {
    const info = args[0] as { version?: string } | undefined
    setState({
      phase: 'downloaded',
      latest: typeof info?.version === 'string' ? info.version : state.latest,
      percent: 100,
      message: null
    })
  })

  autoUpdater.on('error', (...args) => {
    const error = args[0]
    handleFailure(error instanceof Error ? error.message : String(error ?? '更新失败'))
  })

  updater = autoUpdater
  return updater
}

export async function check(): Promise<UpdateState> {
  const instance = ensureUpdater()
  if (!instance) return getState()
  if (busy) return getState()
  busy = true
  setState({ phase: 'checking', message: null, percent: null })
  try {
    await instance.checkForUpdates()
  } catch (error) {
    handleFailure(error instanceof Error ? error.message : String(error))
  } finally {
    busy = false
  }
  return getState()
}

export async function download(): Promise<UpdateState> {
  const instance = ensureUpdater()
  if (!instance) return getState()
  if (state.phase === 'downloading') return getState()

  if (state.phase !== 'available' && state.phase !== 'error') {
    return setState({ message: '当前没有可下载的更新，先检查一次。' })
  }

  setState({ phase: 'downloading', percent: 0, message: null })
  try {
    await instance.downloadUpdate()
  } catch (error) {
    handleFailure(error instanceof Error ? error.message : String(error))
  }
  return getState()
}

/** 安装下载好的包并重启。没下载完就给明确提示，不静默失败。 */
export function install(): { ok: boolean; error?: string } {
  const instance = ensureUpdater()
  if (!instance) return { ok: false, error: '开发模式无法安装更新' }
  if (state.phase !== 'downloaded') return { ok: false, error: '更新包还没下载完' }
  // 先让界面收到提示，再真正退出，避免窗口关闭时看起来像崩溃。
  setState({ message: '正在重启并安装更新…' })
  setImmediate(() => instance.quitAndInstall())
  return { ok: true }
}
