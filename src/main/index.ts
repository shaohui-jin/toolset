import { app, BrowserWindow, Menu, ipcMain, shell, type Rectangle } from 'electron'
import { join } from 'node:path'
import { IPC, type Result } from '../shared/contract'
import { installVersion, listAvailable, readSnapshot, uninstallVersion, useVersion } from './nvm'
import { assertPid, killProcess, listListeningPorts } from './ports'
import * as update from './update'

/** nvm-windows 的发布页。只打开系统浏览器，不在应用内嵌网页。 */
const NVM_DOWNLOAD_URL = 'https://github.com/coreybutler/nvm-windows/releases'

function handle<T>(
  channel: string,
  fn: (payload: unknown, sink: (line: string) => void) => Promise<T>
): void {
  ipcMain.handle(channel, async (event, payload: unknown): Promise<Result<T>> => {
    try {
      const sink = (line: string): void => {
        if (!event.sender.isDestroyed()) event.sender.send(IPC.nvmOutput, line)
      }
      return { ok: true, data: await fn(payload, sink) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '调用失败' }
    }
  })
}

function registerIpc(): void {
  handle(IPC.portsList, () => listListeningPorts())
  handle(IPC.portsKill, async (payload) => {
    assertPid(payload)
    await killProcess(payload)
    return null
  })
  handle(IPC.nvmSnapshot, (_payload, sink) => readSnapshot(sink))
  handle(IPC.nvmAvailable, (_payload, sink) => listAvailable(sink))
  handle(IPC.nvmUse, (payload, sink) => useVersion(payload, sink))
  handle(IPC.nvmInstall, (payload, sink) => installVersion(payload, sink))
  handle(IPC.nvmUninstall, (payload, sink) => uninstallVersion(payload, sink))
  ipcMain.handle(IPC.nvmDownload, () => shell.openExternal(NVM_DOWNLOAD_URL))

  /* ---- 自动更新：检查 -> 手动下载（带进度） -> 重启安装 ---- */
  handle(IPC.updateState, async () => update.getState())
  handle(IPC.updateCheck, async () => update.check())
  handle(IPC.updateDownload, async () => update.download())
  handle(IPC.updateInstall, async () => {
    const result = update.install()
    if (!result.ok) throw new Error(result.error ?? '安装失败')
    return null
  })
  // 状态变化主动推给所有窗口，界面不用轮询。
  update.onStateChange((state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.updateChanged, state)
    }
  })
  ipcMain.handle(IPC.windowMinimize, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize()
  })
  ipcMain.handle(IPC.windowToggleMaximize, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.handle(IPC.windowClose, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close()
  })
}

const windowRadius = 22

function roundedWindowShape(width: number, height: number, radius: number): Rectangle[] {
  const rects: Rectangle[] = []
  const r = Math.min(radius, Math.floor(width / 2), Math.floor(height / 2))
  for (let y = 0; y < height; y++) {
    const fromTop = y + 0.5
    const fromBottom = height - y - 0.5
    const distance = fromTop < r ? r - fromTop : fromBottom < r ? r - fromBottom : 0
    const inset =
      distance > 0 ? Math.ceil(r - Math.sqrt(Math.max(0, r * r - distance * distance))) : 0
    const span = width - inset * 2
    if (span > 0) rects.push({ x: inset, y, width: span, height: 1 })
  }
  return rects
}

function applyWindowShape(win: BrowserWindow): void {
  if (win.isMaximized()) {
    win.setShape([])
    return
  }
  const { width, height } = win.getContentBounds()
  win.setShape(roundedWindowShape(width, height, windowRadius))
}

function createWindow(): void {
  Menu.setApplicationMenu(null)
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 800,
    minHeight: 560,
    title: '工具集',
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const publishMaximized = (): void => {
    win.webContents.send(IPC.windowMaximized, win.isMaximized())
  }
  win.on('maximize', () => {
    publishMaximized()
    applyWindowShape(win)
  })
  win.on('unmaximize', () => {
    publishMaximized()
    applyWindowShape(win)
  })
  win.on('resize', () => applyWindowShape(win))
  win.on('ready-to-show', () => applyWindowShape(win))

  // 打包后启动时自动查一次；开发模式 update.check() 会自己短路。
  win.once('ready-to-show', () => {
    void update.check()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  registerIpc()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})
