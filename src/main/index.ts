import { app, BrowserWindow, dialog, Menu, ipcMain, shell, type Rectangle } from 'electron'
import { mkdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { IPC, type ImageSaveInput, type MigrateLogEntry, type Result } from '../shared/contract'
import * as disk from './disk'
import * as recommend from './recommend'
import * as hosts from './hosts'
import * as image from './image'
import {
  installVersion,
  listInstallable,
  listMirrors,
  readSnapshot,
  setMirror,
  uninstallVersion,
  useVersion
} from './nvm'
import {
  assertKillMode,
  assertPid,
  killByQuery,
  killProcess,
  listListeningPorts,
  resolveKill
} from './ports'
import * as registry from './registry'
import * as update from './update'

/**
 * 迁移日志落到 userData。
 *
 * 不落盘的话，关掉应用后「迁移记录」和「还原」入口一起消失，
 * 已经迁走的目录就再也回不来了。disk.ts 本身不引 electron，
 * 这里把读写实现注入进去，它保持可被普通 node 测试。
 */
function setupMigrateLogStore(): void {
  const file = join(app.getPath('userData'), 'migrate-log.json')
  disk.useMigrateLogStore({
    read: async () => {
      try {
        const text = await readFile(file, 'utf8')
        const parsed = JSON.parse(text) as unknown
        if (!Array.isArray(parsed)) return []
        return parsed.filter((item): item is MigrateLogEntry => {
          const value = item as Record<string, unknown> | null
          return Boolean(
            value && typeof value.source === 'string' && typeof value.dest === 'string'
          )
        })
      } catch {
        // 文件不存在或损坏都当作空列表，不影响新增记录。
        return []
      }
    },
    write: async (entries) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(entries, null, 2), 'utf8')
    }
  })
}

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

/** 把事件推给所有窗口。测速与扫描的进度都靠它，页面不用轮询。 */
function broadcast(channel: string, ...args: unknown[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args)
  }
}

function registerIpc(): void {
  handle(IPC.portsList, () => listListeningPorts())
  handle(IPC.portsResolve, (payload) => resolveKill(String(payload ?? '')))
  handle(IPC.portsKillQuery, async (payload) => {
    // 页面传的是「原始查询 + 预览里确认过的 PID 列表」；解析、校验、执行都在主进程。
    const value = (payload ?? {}) as { query?: unknown; pids?: unknown }
    const query = typeof value.query === 'string' ? value.query : ''
    const pids = Array.isArray(value.pids)
      ? value.pids.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0)
      : undefined
    return killByQuery(query, pids)
  })
  handle(IPC.portsKill, async (payload) => {
    // 页面只传 PID 和范围；进程名由主进程用 PID 反查，不接受任意字符串。
    const value = (payload ?? {}) as { pid?: unknown; mode?: unknown }
    assertPid(value.pid)
    assertKillMode(value.mode)
    return killProcess(value.pid, value.mode)
  })
  handle(IPC.nvmSnapshot, (_payload, sink) => readSnapshot(sink))
  handle(IPC.nvmAvailable, (_payload, sink) => listInstallable(sink))
  handle(IPC.nvmMirrors, async () => listMirrors())
  handle(IPC.nvmSetMirror, async (payload, sink) => {
    const value = (payload ?? {}) as { nodeUrl?: unknown; npmUrl?: unknown }
    return setMirror(value.nodeUrl, value.npmUrl, sink)
  })
  handle(IPC.nvmUse, (payload, sink) => useVersion(payload, sink))
  handle(IPC.nvmInstall, (payload, sink) => installVersion(payload, sink))
  handle(IPC.nvmUninstall, (payload, sink) => uninstallVersion(payload, sink))
  ipcMain.handle(IPC.nvmDownload, () => shell.openExternal(NVM_DOWNLOAD_URL))

  /* ---- 图片压缩：文件读写在主进程，编解码在渲染进程 ---- */
  handle(IPC.imagePick, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return []
    return image.pick(result.filePaths)
  })
  handle(IPC.imageSave, async (payload) => image.save(payload as ImageSaveInput))

  /* ---- hosts ---- */
  handle(IPC.hostsSnapshot, async () => hosts.snapshot())
  handle(IPC.hostsSaveProfile, async (payload) => hosts.saveProfile(payload))
  handle(IPC.hostsDeleteProfile, async (payload) => hosts.deleteProfile(payload))
  handle(IPC.hostsApply, async (payload) => hosts.apply(payload))
  handle(IPC.hostsRestore, async () => hosts.restore())

  /* ---- npm 源：测速后用 ~/.npmrc 切换，只改 registry 一行 ---- */
  handle(IPC.registryState, async () => registry.state())
  handle(IPC.registryTest, async () =>
    registry.testAndRemember((tested, total) => {
      broadcast(IPC.registryProgress, tested, total)
    })
  )
  handle(IPC.registrySet, async (payload) => registry.setRegistry(payload))
  handle(IPC.registryRestore, async () => registry.restore())

  /* ---- 磁盘：按盘浏览、删除、迁移 ---- */
  handle(IPC.diskVolumes, async () => disk.volumes())
  handle(IPC.diskList, async (payload) => {
    const value = (payload ?? {}) as { dir?: unknown; showHidden?: unknown }
    const dir = typeof value.dir === 'string' ? value.dir : ''
    if (!dir) throw new Error('缺少要查看的目录')

    const listing = await disk.list(dir, { showAll: Boolean(value.showHidden) })

    /*
     * 列表立刻返回，体积在后台逐个算完再推。
     * 目录要递归整棵子树，C:\Windows 这种要几十秒；
     * 挡在 list() 里就是「点 C 盘没动静」的根源。
     *
     * 受保护目录不排队：它们不允许操作，统计出来也没用；
     * 而且像 C:\ProgramData 大量子目录需要管理员权限才读得到，
     * 硬算是 0 字节，显示出来反而误导人。
     */
    const targets = listing.nodes
      .filter((node) => node.kind === 'dir' && node.state === 'normal')
      .map((node) => node.path)
    void disk.measureNodes(
      listing.root,
      targets,
      (item) => {
        broadcast(IPC.diskNodeSize, item)
      },
      (path) => {
        broadcast(IPC.diskMeasureStart, { root: listing.root, path })
      }
    )

    return listing
  })
  handle(IPC.diskPickDir, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择要查看的目录',
      properties: ['openDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })
  handle(IPC.diskPickDest, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择迁移目标目录',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })
  handle(IPC.diskDelete, async (payload) => {
    if (!Array.isArray(payload)) throw new Error('要清理的路径无效')
    return disk.remove(
      payload.filter((item): item is string => typeof item === 'string'),
      (path, done, total) => {
        broadcast(IPC.diskProgress, path, done, total)
      }
    )
  })
  handle(IPC.diskRemoveOne, async (payload) => {
    const path = String(payload ?? '')
    if (!path) throw new Error('缺少要删除的路径')
    return disk.removeOne(path, (target, done, total) => {
      broadcast(IPC.diskProgress, target, done, total)
    })
  })
  handle(IPC.diskPlanMigrate, async (payload) => {
    const value = (payload ?? {}) as { source?: unknown; destRoot?: unknown }
    const source = typeof value.source === 'string' ? value.source : ''
    const destRoot = typeof value.destRoot === 'string' ? value.destRoot : ''
    if (!source || !destRoot) throw new Error('缺少源或目标目录')
    return disk.planMigrate(source, destRoot)
  })
  handle(IPC.diskMigrate, async (payload) => {
    const value = (payload ?? {}) as { source?: unknown; destRoot?: unknown }
    const source = typeof value.source === 'string' ? value.source : ''
    const destRoot = typeof value.destRoot === 'string' ? value.destRoot : ''
    if (!source || !destRoot) throw new Error('缺少源或目标目录')
    return disk.migrate(source, destRoot, (path, done, total) => {
      broadcast(IPC.diskProgress, path, done, total)
    })
  })
  handle(IPC.diskClearCache, async () => {
    disk.clearSizeCache()
    return disk.sizeCacheInfo()
  })
  /* ---- 推荐清理：按规则表点名已知安全位置 ---- */
  handle(IPC.diskSuggestions, async () =>
    recommend.scan(
      (done, total) => {
        broadcast(IPC.diskSuggestionProgress, done, total)
      },
      (item) => {
        broadcast(IPC.diskSuggestionFound, item)
      }
    )
  )
  handle(IPC.diskMigrateLog, async () => disk.migrateLog())
  handle(IPC.diskRestore, async (payload) => disk.restore(String(payload ?? '')))
  handle(IPC.diskHolders, async (payload) => {
    const path = String(payload ?? '')
    if (!path) throw new Error('缺少要检查的路径')
    return disk.holders(path)
  })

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
  setupMigrateLogStore()
  registerIpc()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})
