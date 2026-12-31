import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  ipcMain,
  Notification,
  screen,
  shell,
  type Rectangle
} from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { deflateRawSync } from 'node:zlib'
import { dirname, join } from 'node:path'
// 窗口图标：构建期收进 out/，不依赖 exe 的隐式回退，也不依赖 build/ 是否进包。
import windowIconFile from '../../build/icon.ico?asset'
import {
  IPC,
  type ClipItem,
  type DbInstanceInput,
  type ImageSaveInput,
  type RecordSaveInput,
  type JenkinsBuildState,
  type JenkinsInstanceInput,
  type MigrateLogEntry,
  type ProjectScan,
  type ProxyBackup,
  type ProxyProfile,
  type ProxyEditInput,
  type Result
} from '../shared/contract'
import { detectClipboard } from '../shared/clipboard-detect'
import { XLSX_MAX_ROWS, buildXlsx } from '../shared/xlsx'
import * as disk from './disk'
import * as copyHint from './copy-hint'
import * as settings from './settings'
import * as jenkins from './jenkins'
import * as projects from './projects'
import * as recommend from './recommend'
import * as hosts from './hosts'
import * as image from './image'
import * as recorder from './recorder'
import * as desktop from './desktop'
import * as desktopConfig from './desktop-config'
import * as desktopBox from './desktop-box'
import * as dataFile from './data-file'
import * as csvPager from './csv-pager'
import * as dataTail from './data-tail'
import * as sshTunnel from './ssh-tunnel'
import * as proxy from './proxy'
import * as repoCheck from './repo-check-io'
import * as clip from './clipboard-watch'
import * as archive from './archive'
import * as index from './file-index'
import * as duplicates from './duplicates'
import * as netLocal from './net-local'
import { assertExistingFile, assertFilePath } from './file-actions'
import { hashFile } from './file-hash'
import * as health from './health-collect'
import * as envSnapshot from './env-snapshot'
import * as healthSnapshots from './health-snapshots'
import * as contentSearch from './content-search'
import * as network from './network'
import * as sysview from './sysview'
import { buildPidMap } from './sys-map'
import {
  isQuitting,
  setupTray,
  teardownTray,
  refreshTrayMenu,
  showPanel,
  applyGlobalShortcuts,
  shortcutStatus,
  PANEL_WIDTH,
  PANEL_HEIGHT,
  PANEL_MIN_WIDTH,
  PANEL_MIN_HEIGHT
} from './tray'
import {
  installVersion,
  listGlobalPackages,
  listInstallable,
  listMirrors,
  readSnapshot,
  setMirror,
  uninstallGlobalPackage,
  uninstallVersion,
  useVersion
} from './nvm'
import {
  assertKillMode,
  assertPid,
  killByQuery,
  killProcess,
  killTree,
  listListeningPorts,
  listListeningPortsWithOwners,
  pidChain,
  portTree,
  resolveKill
} from './ports'
import * as registry from './registry'
import * as db from './db'
import * as certs from './certs'
import * as docker from './docker'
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

/**
 * 项目清单落到 userData。
 *
 * 只存「用户加进来哪些项目」，不存项目状态：
 * 脏文件数、依赖体积随时会变，存下来下次打开就是过期数据。
 * 项目里的任何文件都不碰。
 */
function setupProjectStore(): void {
  const file = join(app.getPath('userData'), 'projects.json')
  projects.useProjectStore({
    read: async () => {
      try {
        const text = await readFile(file, 'utf8')
        const parsed = JSON.parse(text) as unknown
        const value = parsed as Record<string, unknown> | null
        if (!value || !Array.isArray(value.projects)) return null
        return {
          projects: value.projects.filter((item): item is string => typeof item === 'string'),
          items: Array.isArray(value.items) ? (value.items as ProjectScan['items']) : [],
          visitedDirs: typeof value.visitedDirs === 'number' ? value.visitedDirs : 0,
          truncated: Boolean(value.truncated),
          scannedAt: typeof value.scannedAt === 'number' ? value.scannedAt : null
        }
      } catch {
        // 文件不存在或损坏都当作空清单。
        return null
      }
    },
    write: async (scan) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(scan, null, 2), 'utf8')
    }
  })
}

/**
 * Jenkins 实例落到 userData。
 *
 * Token 在 jenkins.ts 里已经用 safeStorage 加密过，这里只管读写字节。
 * 文件本身不含明文，拷到别的机器也解不开（DPAPI 绑当前 Windows 用户）。
 */
function setupJenkinsStore(): void {
  const file = join(app.getPath('userData'), 'jenkins.json')
  jenkins.useJenkinsStore({
    read: async () => {
      try {
        const text = await readFile(file, 'utf8')
        const parsed = JSON.parse(text) as unknown
        if (!Array.isArray(parsed)) return []
        return parsed.filter(
          (item): item is jenkins.StoredInstance =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as jenkins.StoredInstance).id === 'string' &&
            typeof (item as jenkins.StoredInstance).url === 'string' &&
            typeof (item as jenkins.StoredInstance).username === 'string'
        )
      } catch {
        // 文件不存在或损坏都当作空清单，不影响新建实例。
        return []
      }
    },
    write: async (items) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(items, null, 2), 'utf8')
    }
  })
}

/**
 * 数据库连接落到 userData。
 *
 * 与 Jenkins 同构：密码只存 safeStorage 加密后的 base64，明文不落盘。
 */
function setupDbStore(): void {
  const file = join(app.getPath('userData'), 'db-instances.json')
  db.useDbStore({
    read: async () => {
      try {
        const text = await readFile(file, 'utf8')
        const parsed = JSON.parse(text) as unknown
        if (!Array.isArray(parsed)) return []
        return parsed.filter(
          (item): item is db.StoredDbInstance =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as db.StoredDbInstance).id === 'string' &&
            typeof (item as db.StoredDbInstance).kind === 'string'
        )
      } catch {
        return []
      }
    },
    write: async (items) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(items, null, 2), 'utf8')
    }
  })
}

/**
 * 代理方案落到 userData。
 *
 * 三个文件分开存：
 *   - proxy-profiles.json  用户保存的方案
 *   - proxy-applied.json   上次应用的是哪个方案（用于界面高亮）
 *   - proxy-backup.json    第一次动手之前的三处原值，还原时按它写回
 *
 * 备份单独放，不和方案混在一起：它代表「我动手之前的样子」，
 * 每次切换都覆盖的话，还原就变成「回到上一次」而不是「回到原样」。
 */
function setupProxyStore(): void {
  const dir = app.getPath('userData')
  const profilesFile = join(dir, 'proxy-profiles.json')
  const appliedFile = join(dir, 'proxy-applied.json')
  const backupFile = join(dir, 'proxy-backup.json')

  const readJson = async (file: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as unknown
    } catch {
      // 文件不存在或损坏都当作空，不影响页面打开。
      return null
    }
  }

  const writeJson = async (file: string, value: unknown): Promise<void> => {
    mkdirSync(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
  }

  proxy.useProxyStore({
    readProfiles: async () => {
      const parsed = await readJson(profilesFile)
      if (!Array.isArray(parsed)) return []
      return parsed.filter((item): item is ProxyProfile => {
        const value = item as ProxyProfile | null
        return Boolean(value && typeof value.id === 'string' && typeof value.name === 'string')
      })
    },
    writeProfiles: (items) => writeJson(profilesFile, items),
    readApplied: async () => {
      const parsed = (await readJson(appliedFile)) as { id?: unknown } | null
      return typeof parsed?.id === 'string' ? parsed.id : null
    },
    writeApplied: (id) => writeJson(appliedFile, { id }),
    readBackup: async () => {
      const parsed = (await readJson(backupFile)) as ProxyBackup | null
      if (!parsed || typeof parsed !== 'object') return null
      const system = (parsed.system ?? {}) as Partial<ProxyBackup['system']>
      return {
        system: {
          enable: Boolean(system.enable),
          server: typeof system.server === 'string' ? system.server : '',
          override: typeof system.override === 'string' ? system.override : ''
        },
        git: typeof parsed.git === 'string' ? parsed.git : '',
        npm: typeof parsed.npm === 'string' ? parsed.npm : '',
        // 老备份文件里没有这个字段，读成空串表示「原值没有配源」。
        registry: typeof parsed.registry === 'string' ? parsed.registry : ''
      }
    },
    writeBackup: (value) => writeJson(backupFile, value)
  })
}

/**
 * 剪贴板历史落到 userData。
 *
 * 图片单独放目录：一条截图 base64 后能有几 MB，塞进 json 会让整个
 * 历史文件变得读写都慢，而且删一条记录也没法回收空间。
 */
function setupClipStore(): void {
  const dir = app.getPath('userData')
  const file = join(dir, 'clipboard.json')
  const imageDir = join(dir, 'clipboard-img')

  clip.useClipStore({
    read: async () => {
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
        if (!Array.isArray(parsed)) return []
        return parsed.filter((item): item is ClipItem => {
          const value = item as ClipItem | null
          return Boolean(value && typeof value.id === 'string' && typeof value.at === 'number')
        })
      } catch {
        // 文件不存在或损坏都当作空历史。
        return []
      }
    },
    write: async (items) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(items, null, 2), 'utf8')
    },
    imageDir: () => imageDir
  })
}

/** 文件索引落到 userData。索引可能几十 MB，单独一个文件。 */
function setupIndexStore(): void {
  const file = join(app.getPath('userData'), 'file-index.json')

  index.useIndexStore({
    read: async () => {
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
        const value = parsed as { builtAt?: unknown; roots?: unknown; entries?: unknown } | null
        if (!value || !Array.isArray(value.entries)) return null
        return {
          builtAt: typeof value.builtAt === 'number' ? value.builtAt : 0,
          roots: Array.isArray(value.roots)
            ? value.roots.filter((item): item is string => typeof item === 'string')
            : [],
          entries: value.entries as { p: string; n: string; s: number; m: number }[]
        }
      } catch {
        return null
      }
    },
    write: async (data) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(data), 'utf8')
    },
    file: () => file
  })
}

/** 本机用户偏好落到 userData/settings.json。 */
function setupSettingsStore(): void {
  const file = join(app.getPath('userData'), 'settings.json')
  settings.useSettingsStore({
    read: async () => JSON.parse(await readFile(file, 'utf8')) as unknown,
    write: async (value) => {
      mkdirSync(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
    }
  })
}

/** 主面板窗口；复制提示点动作时要靠它唤起面板并通知切页。 */
let panelWindow: BrowserWindow | null = null

/**
 * 复制命中快捷提示时调用。
 *
 * 面板自己在最前台时不弹：用户在本应用里复制（比如复制哈希）不需要提示。
 */
function maybeShowCopyHint(text: string): void {
  const preference = settings.get()
  if (!preference.copyHint) return
  if (
    panelWindow &&
    !panelWindow.isDestroyed() &&
    panelWindow.isVisible() &&
    panelWindow.isFocused()
  ) {
    return
  }
  const hint = detectClipboard(text)
  if (!hint) return
  // 这类内容没有勾选时不弹（设置 → 偏好设置 → 支持的内容）。
  if (!preference.copyHintKinds[hint.kind]) return
  // 路径必须真实存在才提示：打开一个不存在的目录没有意义。
  if (hint.kind === 'path') {
    const first = hint.actions[0]?.direct
    if (!first || first.kind !== 'reveal' || !existsSync(first.path)) return
  }
  // 动作对应的功能被关掉时不再提示；全部关掉就整个不弹。直接动作不依赖工具开关。
  const actions = hint.actions.filter((action) => {
    if (action.direct) return true
    return Boolean(action.toolId) && !preference.disabledTools.includes(action.toolId!)
  })
  if (actions.length === 0) return
  copyHint.show(
    { ...hint, actions },
    preference.copyHintStyle,
    screen.getCursorScreenPoint(),
    preference.theme
  )
}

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

/** 已经通知过的构建，避免「done 状态」被重复推一次就弹两次通知。 */
const notified = new Set<string>()

/**
 * 构建结束时弹一条系统通知。
 *
 * 只在 done / failed 弹一次：跟进循环每秒都会推 running，不拦住会刷屏。
 * 点通知把窗口拉起来 —— 人去看日志才是下一步动作。
 */
function notifyIfFinished(
  instanceId: string,
  jobUrl: string,
  jobName: string,
  state: JenkinsBuildState
): void {
  if (state.phase !== 'done' && state.phase !== 'failed') return
  if (!Notification.isSupported()) return

  /*
   * key 用完整 job 地址，不用名字。
   * 不同文件夹下常有同名 job（比如每个产品线都有 build），
   * 只按名字去重会让后结束的那个被吞掉，看不到通知。
   */
  const key = `${instanceId}:${jobUrl}#${state.number ?? 0}`
  if (notified.has(key)) return
  notified.add(key)
  if (notified.size > 200) notified.clear()

  const ok = state.phase === 'done'
  const title = ok ? `${jobName} 构建成功` : `${jobName} 构建失败`
  const body = ok
    ? `#${state.number ?? '?'} 用时 ${formatDuration(state.durationMs)}`
    : `#${state.number ?? '?'} ${state.result ?? state.error ?? '未完成'}`

  const notification = new Notification({ title, body })
  notification.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  notification.show()
}

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '—'
  const total = Math.round(ms / 1000)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return mins > 0 ? `${mins} 分 ${secs} 秒` : `${secs} 秒`
}

function registerIpc(): void {
  /*
   * 磁盘页的占用检测要显示完整进程链路。
   * disk.ts 不引 electron，这里把实现注入进去，它保持可被普通 node 测试。
   */
  disk.useChainLookup({ lookup: (pid) => pidChain(pid) })

  handle(IPC.portsList, async () => listListeningPortsWithOwners(await projects.projectPaths()))
  handle(IPC.portsTree, async () => portTree(await projects.projectPaths()))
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
    // tree 是另一条路：它要重新取一次进程树，按后代顺序结束，不能塞进 KILL_SCRIPT。
    if (value.mode === 'tree') return killTree(value.pid)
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
  handle(IPC.nvmPackages, (payload) => listGlobalPackages(payload))
  handle(IPC.nvmUninstallPackage, (payload, sink) => {
    const value = (payload ?? {}) as { version?: unknown; name?: unknown }
    return uninstallGlobalPackage(value.version, value.name, sink)
  })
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
  handle(IPC.imagePickPaths, async (payload) => {
    const paths = Array.isArray(payload)
      ? payload.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : []
    return image.pick(paths)
  })

  /* ---- 屏幕录制：列可录来源、保存 webm ---- */
  handle(IPC.recordSources, async () => recorder.listSources())
  handle(IPC.recordSave, async (payload) => recorder.save(payload as RecordSaveInput))

  /* ---- 桌面整理：悬浮收纳盒（多分区）+ 一键归类（只移动桌面散落文件，可撤销） ---- */
  const desktopLog = join(app.getPath('userData'), 'desktop-organize-log.json')
  const desktopConfigFile = join(app.getPath('userData'), 'desktop-organize-config.json')
  const readDesktopConfig = () => desktopConfig.readConfig(desktopConfigFile)
  handle(IPC.desktopOverview, async () =>
    desktop.desktopOverview(app.getPath('desktop'), desktopLog, await readDesktopConfig())
  )
  handle(IPC.desktopPlan, async () =>
    desktop.planDesktop(app.getPath('desktop'), await readDesktopConfig())
  )
  handle(IPC.desktopApply, async () =>
    desktop.applyDesktop(app.getPath('desktop'), desktopLog, await readDesktopConfig())
  )
  handle(IPC.desktopUndo, async () => desktop.undoDesktop(app.getPath('desktop'), desktopLog))
  handle(IPC.desktopConfigGet, async () => readDesktopConfig())
  handle(IPC.desktopConfigSet, async (payload) => {
    const desktopDir = app.getPath('desktop')
    const before = await readDesktopConfig()
    const config = await desktopConfig.writeConfig(desktopConfigFile, payload, desktopDir)
    const oldRoot = desktop.resolveOrganizeRoot(desktopDir, before)
    const nextRoot = desktop.resolveOrganizeRoot(desktopDir, config)
    let relocated = 0
    let relocateFailed: { name: string; error: string }[] = []
    if (oldRoot.toLowerCase() !== nextRoot.toLowerCase()) {
      // 整理目录变化：收纳盒里托管的文件/文件夹跟着迁到新目录对应的分区子目录
      const outcome = await desktopBox.setOrganizeRoot(nextRoot)
      relocated = outcome.relocated
      relocateFailed = outcome.failed
    }
    return { config, relocated, relocateFailed }
  })
  handle(IPC.desktopPickOrganizeDir, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择整理根目录',
      properties: ['openDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })
  handle(IPC.desktopBoxState, async () => desktopBox.getState())
  handle(IPC.desktopBoxShow, async (payload) => desktopBox.setVisible(payload))
  handle(IPC.desktopBoxRename, async (payload) => desktopBox.rename(payload))
  handle(IPC.desktopBoxAdd, async (payload) => desktopBox.add(payload))
  handle(IPC.desktopBoxRemove, async (payload) => desktopBox.remove(payload))
  handle(IPC.desktopBoxRenameItem, async (payload) => desktopBox.renameItem(payload))
  handle(IPC.desktopBoxMoveItem, async (payload) => desktopBox.moveItem(payload))
  handle(IPC.desktopBoxAddPartition, async () => desktopBox.createPartition())
  handle(IPC.desktopBoxRenamePartition, async (payload) => desktopBox.renamePartitionTitle(payload))
  handle(IPC.desktopBoxRemovePartition, async (payload) => desktopBox.deletePartition(payload))
  handle(IPC.desktopBoxCollapsed, async (payload) => desktopBox.setCollapsed(payload))
  handle(IPC.desktopBoxPinned, async (payload) => desktopBox.setPinned(payload))
  handle(IPC.desktopBoxOpen, async (payload) => desktopBox.openItem(payload))
  handle(IPC.desktopOpenOrganize, async () => {
    showPanel()
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.webContents.send(IPC.panelOpenTool, { id: 'desktop', params: {} })
    }
    return null
  })

  /* ---- hosts：已并入代理页，只剩还原入口 ---- */
  handle(IPC.hostsRestore, async () => hosts.restore())

  /* ---- 数据库：连接管理 + SQL 透传 ---- */
  handle(IPC.dbInstances, async () => db.listInstances())
  handle(IPC.dbSaveInstance, async (payload) => db.saveInstance(payload as DbInstanceInput))
  handle(IPC.dbRemoveInstance, async (payload) => db.removeInstance(String(payload ?? '')))
  handle(IPC.dbTest, async (payload) => db.testConnection(String(payload ?? '')))
  handle(IPC.dbCatalog, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; database?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    if (!id) throw new Error('缺少连接 id')
    return db.catalog(id, typeof value.database === 'string' ? value.database : undefined)
  })
  handle(IPC.dbColumns, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; schema?: unknown; table?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const table = typeof value.table === 'string' ? value.table : ''
    if (!id || !table) throw new Error('缺少连接 id 或表名')
    return db.columns(id, typeof value.schema === 'string' ? value.schema : '', table)
  })
  handle(IPC.dbQuery, async (payload) => {
    const value = (payload ?? {}) as {
      id?: unknown
      sql?: unknown
      limit?: unknown
      offset?: unknown
      database?: unknown
      collection?: unknown
      params?: unknown
    }
    const id = typeof value.id === 'string' ? value.id : ''
    const sql = typeof value.sql === 'string' ? value.sql : ''
    if (!id) throw new Error('缺少连接 id')
    return db.query(id, sql, {
      limit: typeof value.limit === 'number' ? value.limit : undefined,
      offset: typeof value.offset === 'number' ? value.offset : undefined,
      database: typeof value.database === 'string' ? value.database : undefined,
      collection: typeof value.collection === 'string' ? value.collection : undefined,
      params: Array.isArray(value.params) ? value.params : undefined
    })
  })
  handle(IPC.dbDisconnect, async (payload) => db.disconnect(String(payload ?? '')))
  handle(IPC.dbPickFile, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择 SQLite 数据库文件',
      properties: ['openFile'],
      filters: [
        { name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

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
  handle(IPC.diskVolumes, async (payload) => {
    // 只有显式要求时才重探盘符：探测断开的网络盘会卡几秒。
    if (payload === true) disk.invalidateVolumes()
    return disk.volumes()
  })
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
      title: '选择目录',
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

  /* ---- 项目：读清单、追加发现、移除单个、跑脚本 ---- */
  const scanEvents = (): projects.ScanOptions => ({
    onFound: (item) => broadcast(IPC.projectsFound, item),
    onProgress: (visitedDirs) => broadcast(IPC.projectsProgress, { visitedDirs })
  })

  handle(IPC.projectsScan, async (payload) => {
    // 不传参：读清单并读出各项目状态，不扫任何目录，也不改扫描时间。
    // 显式传目录：只做一次性发现，不写清单。
    if (Array.isArray(payload)) {
      return projects.scan(
        payload.filter((item): item is string => typeof item === 'string'),
        scanEvents()
      )
    }
    return projects.load({ onFound: (item) => broadcast(IPC.projectsFound, item) })
  })
  handle(IPC.projectsRefresh, async () =>
    projects.refresh({ onFound: (item) => broadcast(IPC.projectsFound, item) })
  )
  handle(IPC.projectsAddRoot, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择放项目的目录',
      properties: ['openDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) {
      // 取消也要把当前清单给回去，界面不用自己判断空值。
      return projects.load()
    }
    // 追加而不是替换：之前的项目必须留住。
    return projects.addRoot(result.filePaths[0]!, scanEvents())
  })
  handle(IPC.projectsRemoveProject, async (payload) => {
    const path = String(payload ?? '')
    if (!path) throw new Error('缺少要移除的项目路径')
    return projects.removeProject(path)
  })
  handle(IPC.projectsRun, async (payload) => {
    const value = (payload ?? {}) as { path?: unknown; script?: unknown }
    const path = typeof value.path === 'string' ? value.path : ''
    const script = typeof value.script === 'string' ? value.script : ''
    if (!path) throw new Error('缺少项目路径')
    return projects.runScript(path, script, (line) => {
      broadcast(IPC.projectsOutput, { path, line })
    })
  })
  handle(IPC.projectsStop, async (payload) => {
    const path = String(payload ?? '')
    if (!path) throw new Error('缺少项目路径')
    await projects.stopScript(path)
    return null
  })
  handle(IPC.projectsCheck, async (payload) => {
    const path = String(payload ?? '')
    if (!path) throw new Error('缺少项目路径')
    return repoCheck.check(path)
  })
  handle(IPC.projectsPaths, async () => projects.projectPaths())
  handle(IPC.projectsPorts, async () => projects.runningServices())

  /* ---- 代理：系统 / git / npm / npm 源 四项一起切 ---- */
  handle(IPC.proxyState, async () => proxy.state())
  handle(IPC.proxyPreview, async (payload) => proxy.previewEdit(payload as ProxyEditInput))
  handle(IPC.proxyApplyEdit, async (payload) => proxy.applyEdit(payload as ProxyEditInput))
  handle(IPC.proxyPlan, async (payload) => proxy.plan(String(payload ?? '')))
  handle(IPC.proxyApply, async (payload) => proxy.apply(String(payload ?? '')))
  handle(IPC.proxyRestore, async () => proxy.restore())
  handle(IPC.proxySaveProfile, async (payload) => proxy.saveProfile(payload as ProxyProfile))
  handle(IPC.proxyDeleteProfile, async (payload) => proxy.deleteProfile(String(payload ?? '')))

  /* ---- 剪贴板：后台轮询，变化时推给界面 ---- */
  handle(IPC.clipList, async () => clip.list())
  handle(IPC.clipCopy, async (payload) => {
    await clip.copyToClipboard(String(payload ?? ''))
    return null
  })
  handle(IPC.clipRemove, async (payload) => clip.remove(String(payload ?? '')))
  handle(IPC.clipTogglePin, async (payload) => clip.togglePin(String(payload ?? '')))
  handle(IPC.clipClear, async () => {
    // 一条条删，顺带清掉图片文件。
    for (const item of [...clip.list()]) await clip.remove(item.id)
    return clip.list()
  })
  handle(IPC.clipTogglePause, async () => clip.togglePause())
  handle(IPC.clipPaused, async () => clip.isPaused())
  handle(IPC.clipImage, async (payload) => {
    const thumb = String(payload ?? '')
    // 文件名只允许十六进制哈希，挡住 `..\..\` 这类路径穿越。
    if (!/^[a-f0-9]{8,64}$/i.test(thumb)) throw new Error('图片标识不合法')
    const file = join(app.getPath('userData'), 'clipboard-img', `${thumb}.png`)
    const buffer = await readFile(file).catch(() => null)
    if (!buffer) throw new Error('图片已经不在了')
    return `data:image/png;base64,${buffer.toString('base64')}`
  })
  handle(IPC.clipReadText, async () => {
    // 只给首页做即时识别用，不写入历史、不落盘；超长内容直接忽略。
    const text = await clipboard.readText()
    return text.length > 200_000 ? '' : text
  })
  handle(IPC.clipReadFull, async () => {
    // 数据查看的「粘贴剪贴板」：读完整文本，只放内存；超过 30 MB 不打开。
    const text = await clipboard.readText()
    if (text.length > 30 * 1024 * 1024) throw new Error('剪贴板文本超过 30 MB，暂不打开')
    return text
  })

  /* ---- 压缩包：列内容、提取 ---- */
  handle(IPC.archiveList, async (payload) => archive.list(String(payload ?? '')))
  handle(IPC.archivePick, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择压缩包',
      properties: ['openFile'],
      filters: [
        { name: '压缩包', extensions: ['zip', 'tar', 'gz', 'tgz', 'bz2', '7z'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })
  handle(IPC.archiveExtractOne, async (payload) => {
    const value = (payload ?? {}) as { path?: unknown; inner?: unknown }
    const path = typeof value.path === 'string' ? value.path : ''
    const inner = typeof value.inner === 'string' ? value.inner : ''
    if (!path || !inner) throw new Error('缺少压缩包路径或内部路径')
    return archive.extractOne(path, inner)
  })
  handle(IPC.archiveExtractAll, async (payload) => {
    const path = String(payload ?? '')
    if (!path) throw new Error('缺少压缩包路径')
    const result = await dialog.showOpenDialog({
      title: '解压到',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return ''
    const dest = result.filePaths[0]!
    await archive.extractAll(path, dest)
    return dest
  })

  /* ---- 文件索引：后台建，内存搜 ---- */
  handle(IPC.indexStatus, async () => index.status())
  handle(IPC.indexBuild, async () => {
    const result = await index.build(() => broadcast(IPC.indexProgress, index.status()))
    // 重建后重新挂监听：盘符或根目录可能变了，旧监听器未必还在。
    index.startWatching(() => broadcast(IPC.indexProgress, index.status()))
    return result
  })
  handle(IPC.indexDuplicates, async () => duplicates.scan())
  handle(IPC.indexContentSearch, async (payload) => {
    const value = (payload ?? {}) as {
      root?: unknown
      keyword?: unknown
      regex?: unknown
      caseSensitive?: unknown
      extensions?: unknown
      limit?: unknown
    }
    return contentSearch.searchContent({
      root: typeof value.root === 'string' ? value.root : '',
      keyword: typeof value.keyword === 'string' ? value.keyword : '',
      regex: Boolean(value.regex),
      caseSensitive: Boolean(value.caseSensitive),
      extensions: Array.isArray(value.extensions)
        ? value.extensions.filter((item): item is string => typeof item === 'string')
        : [],
      limit: typeof value.limit === 'number' ? value.limit : undefined
    })
  })
  handle(IPC.indexContentCancel, async () => {
    contentSearch.cancelSearch()
    return null
  })
  handle(IPC.indexSearch, async (payload) => {
    const value = (payload ?? {}) as {
      keyword?: unknown
      extensions?: unknown
      minSize?: unknown
      limit?: unknown
    }
    return index.search({
      keyword: typeof value.keyword === 'string' ? value.keyword : '',
      extensions: Array.isArray(value.extensions)
        ? value.extensions.filter((item): item is string => typeof item === 'string')
        : undefined,
      minSize: Number(value.minSize) || 0,
      limit: Number(value.limit) || 200
    })
  })

  /* ---- 文件动作：打开、定位、复制路径 ---- */
  handle(IPC.fileOpen, async (payload) => {
    const path = assertExistingFile(payload)
    const message = await shell.openPath(path)
    if (message) throw new Error(`打开失败：${message}`)
    return null
  })
  handle(IPC.fileReveal, async (payload) => {
    shell.showItemInFolder(assertExistingFile(payload))
    return null
  })
  handle(IPC.pathReveal, async (payload) => {
    const path = assertFilePath(payload)
    if (!existsSync(path)) throw new Error('路径不存在，可能已被移动或删除')
    shell.showItemInFolder(path)
    return null
  })
  handle(IPC.fileCopyPath, async (payload) => {
    clipboard.writeText(assertFilePath(payload))
    return null
  })
  handle(IPC.fileHash, async (payload) => hashFile(payload))
  handle(IPC.copyText, async (payload) => {
    clipboard.writeText(typeof payload === 'string' ? payload : String(payload ?? ''))
    return null
  })
  handle(IPC.fileSaveText, async (payload) => {
    const value = (payload ?? {}) as {
      name?: unknown
      content?: unknown
      filterName?: unknown
      extensions?: unknown
    }
    const rawName = typeof value.name === 'string' ? value.name.trim() : ''
    const name = rawName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'export.txt'
    const content = typeof value.content === 'string' ? value.content : ''
    const exts = Array.isArray(value.extensions)
      ? value.extensions.filter(
          (item): item is string => typeof item === 'string' && /^[a-z0-9]+$/i.test(item)
        )
      : []
    const filters = [
      {
        name: typeof value.filterName === 'string' ? value.filterName : '文本文件',
        extensions: exts.length > 0 ? exts : ['txt']
      }
    ]
    const result = await dialog.showSaveDialog({ title: '保存文件', defaultPath: name, filters })
    if (result.canceled || !result.filePath) return { saved: false, path: null }
    await writeFile(result.filePath, content, 'utf8')
    return { saved: true, path: result.filePath }
  })
  handle(IPC.fileSaveXlsx, async (payload) => {
    const value = (payload ?? {}) as { name?: unknown; rows?: unknown; sheetName?: unknown }
    const rawName = typeof value.name === 'string' ? value.name.trim() : ''
    const name = rawName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'export.xlsx'
    const rows: (string | number | null)[][] = Array.isArray(value.rows)
      ? value.rows
          .slice(0, XLSX_MAX_ROWS + 1)
          .map((row) =>
            Array.isArray(row)
              ? row.map((cell: unknown) =>
                  typeof cell === 'number' || typeof cell === 'string' ? cell : null
                )
              : []
          )
      : []
    const sheetName = typeof value.sheetName === 'string' ? value.sheetName : undefined
    const result = await dialog.showSaveDialog({
      title: '导出 Excel',
      defaultPath: name,
      filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }]
    })
    const empty = { saved: false, path: null, droppedRows: 0, droppedCols: 0, truncatedCells: 0 }
    if (result.canceled || !result.filePath) return empty
    const built = buildXlsx([{ name: sheetName, rows }], {
      compress: (raw) => new Uint8Array(deflateRawSync(raw))
    })
    await writeFile(result.filePath, built.data)
    return {
      saved: true,
      path: result.filePath,
      droppedRows: built.droppedRows,
      droppedCols: built.droppedCols,
      truncatedCells: built.truncatedCells
    }
  })

  /* ---- 环境体检：只读汇总；网络诊断：DNS / TCP / TLS ---- */
  handle(IPC.dataPickFile, async () => dataFile.pickDataFile())
  handle(IPC.dataReadFile, async (payload) =>
    dataFile.readDataFile(typeof payload === 'string' ? payload : '')
  )
  handle(IPC.dataPickXsd, async () => dataFile.pickXsdFile())
  handle(IPC.dataPickSchema, async () => dataFile.pickSchemaFile())
  handle(IPC.dataTailFile, async (payload) => dataTail.tailFile(payload))
  handle(IPC.dataCsvOpen, async (payload) => csvPager.openCsvFile(payload))
  handle(IPC.dataCsvPage, async (payload) => csvPager.readCsvPage(payload))
  handle(IPC.healthCheck, async () => health.check())
  handle(IPC.healthSnapshot, async () => envSnapshot.collect())
  const healthSnapshotFile = join(app.getPath('userData'), 'health-snapshots.json')
  handle(IPC.healthSnapshots, async () => healthSnapshots.listSnapshots(healthSnapshotFile))
  handle(IPC.healthSnapshotSave, async () =>
    healthSnapshots.saveSnapshot(healthSnapshotFile, envSnapshot.collectData)
  )
  handle(IPC.healthSnapshotDiff, async (payload) =>
    healthSnapshots.diffSnapshot(healthSnapshotFile, payload, envSnapshot.collectData)
  )
  handle(IPC.healthSnapshotRemove, async (payload) =>
    healthSnapshots.removeSnapshot(healthSnapshotFile, payload)
  )
  handle(IPC.netDiag, async (payload) => {
    const result = await network.diagnose(payload)
    // 本机上下文（hosts / 系统代理）读不到不影响探测结果，按 null 处理。
    const localContext = await netLocal.collect(result.host, result.port).catch(() => null)
    return { ...result, localContext }
  })

  /* ---- SSH 隧道：通过系统自带 ssh 把本机端口转发到公网 ---- */
  handle(IPC.tunnelStart, async (payload) => sshTunnel.start(payload))
  handle(IPC.tunnelStop, async () => {
    await sshTunnel.stop()
    return null
  })
  handle(IPC.tunnelStatus, async () => sshTunnel.status())
  handle(IPC.tunnelPickDir, async () => {
    const picked = await dialog.showOpenDialog({
      title: '选择要共享的文件夹',
      properties: ['openDirectory']
    })
    return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0]!
  })

  /* ---- 系统视图：列表只读；已装软件可启动官方卸载程序 ---- */
  handle(IPC.sysServices, async () => sysview.services())
  handle(IPC.sysStartup, async () => sysview.startup())
  handle(IPC.sysTasks, async () => sysview.tasks())
  handle(IPC.sysApps, async () => sysview.apps())
  handle(IPC.sysAppsUninstall, async (payload) => {
    await sysview.uninstallApp(payload)
    return null
  })

  /*
   * 端口 ↔ 服务映射。
   *
   * 两页共用同一份映射：服务行要显示占着哪些端口，端口行要显示属于哪个服务。
   * 各查各的会变成两次 PowerShell 往返，而且两边可能对不上。
   */
  handle(IPC.certStores, async () => certs.listStores())
  handle(IPC.certList, async (payload) => certs.listCerts(payload))

  handle(IPC.dockerStatus, async () => docker.dockerStatus())
  handle(IPC.dockerList, async () => docker.listContainers())
  handle(IPC.dockerStart, async (payload) => docker.startContainer(payload))
  handle(IPC.dockerStop, async (payload) => docker.stopContainer(payload))
  handle(IPC.dockerInspect, async (payload) => docker.inspectContainer(payload))
  handle(IPC.dockerLogs, async (payload) => docker.readLogs(payload))
  handle(IPC.dockerFollow, async (payload) => {
    const name = typeof payload === 'string' ? payload : ''
    docker.followLogs(name, (chunk) => broadcast(IPC.dockerLog, { name, chunk }))
    return null
  })
  handle(IPC.dockerUnfollow, async () => {
    docker.stopFollow()
    return null
  })

  handle(IPC.sysPidMap, async () => {
    const [listening, services] = await Promise.all([listListeningPorts(), sysview.services()])
    const map = buildPidMap(
      listening.map((item) => ({ pid: item.pid, ports: item.ports })),
      services.map((item) => ({ pid: item.pid, name: item.name, display: item.display }))
    )
    return {
      portsByPid: [...map.portsByPid],
      servicesByPid: [...map.servicesByPid]
    }
  })

  /* ---- Jenkins：列 job、触发构建、跟进进度与日志 ---- */
  handle(IPC.jenkinsInstances, async () => jenkins.listInstances())
  handle(IPC.jenkinsSaveInstance, async (payload) =>
    jenkins.saveInstance(payload as JenkinsInstanceInput)
  )
  handle(IPC.jenkinsRemoveInstance, async (payload) =>
    jenkins.removeInstance(String(payload ?? ''))
  )
  handle(IPC.jenkinsJobs, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; folderUrl?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    if (!id) throw new Error('缺少实例 id')
    return jenkins.jobs(id, typeof value.folderUrl === 'string' ? value.folderUrl : undefined)
  })
  handle(IPC.jenkinsTest, async (payload) => jenkins.testConnection(String(payload ?? '')))
  handle(IPC.jenkinsSearch, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; keyword?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    if (!id) throw new Error('缺少实例 id')
    return jenkins.search(id, typeof value.keyword === 'string' ? value.keyword : '')
  })
  handle(IPC.jenkinsParams, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    return jenkins.params(id, jobUrl)
  })
  handle(IPC.jenkinsBuild, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown; params?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')

    // 页面只传「参数名 -> 字符串值」；参数名到主进程还要过一遍字符白名单。
    const raw = (value.params ?? {}) as Record<string, unknown>
    const params: Record<string, string> = {}
    for (const [key, item] of Object.entries(raw)) {
      params[key] = typeof item === 'string' ? item : String(item ?? '')
    }
    const jobName = jobUrl.replace(/\/+$/, '').split('/').pop() ?? '构建'
    return jenkins.build(id, jobUrl, params, {
      onBuild: (state) => {
        broadcast(IPC.jenkinsBuildChanged, { instanceId: id, jobUrl, state })
        notifyIfFinished(id, jobUrl, jobName, state)
      },
      onLog: (chunk) => broadcast(IPC.jenkinsLog, { instanceId: id, jobUrl, ...chunk })
    })
  })
  handle(IPC.jenkinsWatch, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown; number?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    const number = Number(value.number)
    const jobName = jobUrl.replace(/\/+$/, '').split('/').pop() ?? '构建'
    await jenkins.watch(id, jobUrl, Number.isInteger(number) && number > 0 ? number : null, {
      onBuild: (state) => {
        broadcast(IPC.jenkinsBuildChanged, { instanceId: id, jobUrl, state })
        notifyIfFinished(id, jobUrl, jobName, state)
      },
      onLog: (chunk) => broadcast(IPC.jenkinsLog, { instanceId: id, jobUrl, ...chunk })
    })
    return null
  })
  handle(IPC.jenkinsStopWatch, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    jenkins.stopWatching(id, jobUrl)
    return null
  })
  handle(IPC.jenkinsRestore, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    return jenkins.snapshot(id, jobUrl)
  })
  handle(IPC.jenkinsBuilds, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown; limit?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    const limit = typeof value.limit === 'number' ? value.limit : undefined
    return jenkins.builds(id, jobUrl, limit)
  })
  handle(IPC.jenkinsBuildLog, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown; number?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    const number = Number(value.number)
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    if (!Number.isInteger(number) || number <= 0) throw new Error('构建号不合法')
    return jenkins.buildLog(id, jobUrl, number)
  })
  handle(IPC.jenkinsAbort, async (payload) => {
    const value = (payload ?? {}) as { id?: unknown; jobUrl?: unknown; number?: unknown }
    const id = typeof value.id === 'string' ? value.id : ''
    const jobUrl = typeof value.jobUrl === 'string' ? value.jobUrl : ''
    const number = Number(value.number)
    if (!id || !jobUrl) throw new Error('缺少实例 id 或 job 地址')
    await jenkins.abort(id, jobUrl, number)
    return null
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
  /* ---- 设置与复制提示小窗 ---- */
  handle(IPC.settingsGet, async () => settings.get())
  handle(IPC.settingsSet, async (payload) => {
    const before = settings.get()
    const next = await settings.update(payload)
    if (JSON.stringify(before.shortcuts) !== JSON.stringify(next.shortcuts)) {
      applyGlobalShortcuts(next.shortcuts)
    }
    // 面板窗口是不透明的，底色要跟着主题走，否则缩放或重绘瞬间会露出旧主题的底色。
    if (before.theme !== next.theme && panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.setBackgroundColor(panelBackgroundColor(next.theme === 'dark'))
    }
    if (before.theme !== next.theme) desktopBox.refreshTheme()
    return next
  })
  handle(IPC.shortcutsStatus, async () => shortcutStatus())
  ipcMain.handle(IPC.hintLayout, (_event, payload: unknown) => {
    copyHint.layout(payload)
  })
  ipcMain.handle(IPC.hintHover, (_event, payload: unknown) => {
    copyHint.hover(payload)
  })
  ipcMain.handle(IPC.hintAction, (_event, payload: unknown) => {
    copyHint.action(payload)
  })
  ipcMain.handle(IPC.hintDismiss, () => {
    copyHint.hide()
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

const windowRadius = 8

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

/**
 * Windows 上无边框但可缩放的窗口（thickFrame 默认开启）外面自带一圈 DWM 不可见缩放边框：
 * 左右各 8 DIP、底部 8 DIP、顶部 0（实测内容 1160x760 的窗口，Win32 窗口矩形是 1176x768，
 * 内容从窗口坐标 (8, 0) 开始）。
 *
 * win.setShape() 的矩形是相对整个窗口（含这圈边框）的坐标，而 getContentBounds() 只给内容区尺寸，
 * 不补偏移的话形状会向左偏 8px：左侧 8px 不可见边框被圈进可见区域，在深色界面上就是一条通高的
 * 浅灰竖条（看起来像左侧滚动条），同时右侧内容反而被裁掉 8px。
 */
const WINDOW_FRAME_INSET = process.platform === 'win32' ? { x: 8, y: 0 } : { x: 0, y: 0 }

function applyWindowShape(win: BrowserWindow): void {
  if (win.isMaximized()) {
    win.setShape([])
    return
  }
  const { width, height } = win.getContentBounds()
  const rects = roundedWindowShape(width, height, windowRadius).map((rect) => ({
    x: rect.x + WINDOW_FRAME_INSET.x,
    y: rect.y + WINDOW_FRAME_INSET.y,
    width: rect.width,
    height: rect.height
  }))
  win.setShape(rects)
}

/**
 * 还原后重新裁剪圆角。
 *
 * unmaximize 事件触发时窗口尺寸还没落定，立刻 getContentBounds()
 * 拿到的是最大化时的尺寸，setShape 就会按错误的大小裁。
 * 等一帧再裁，尺寸已经恢复成正常大小。
 */
function reshapeAfterRestore(win: BrowserWindow): void {
  setTimeout(() => {
    if (!win.isDestroyed()) applyWindowShape(win)
  }, 0)
}

/** 面板窗口底色，与渲染进程的 --bg-0 对齐；不透明窗口靠它避免加载/缩放瞬间露白。 */
function panelBackgroundColor(dark: boolean): string {
  return dark ? '#1b1b1b' : '#f3f3f3'
}

function createWindow(): BrowserWindow {
  Menu.setApplicationMenu(null)
  const win = new BrowserWindow({
    // 面板尺寸，不是应用窗口尺寸：呼出时是一块浮在屏幕中间的面板。
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
    // 最小尺寸按内容区算：侧栏 250 + 页面左右内边距 56 + 可用内容 414。
    // 再小下去端口页的「端口 + 名称 + 路径 + 按钮」就换行了。
    minWidth: PANEL_MIN_WIDTH,
    minHeight: PANEL_MIN_HEIGHT,
    title: '工具集',
    // 多尺寸 ICO（16/24/32/48/64/128 为 DIB，256 为 PNG），
    // 窗口、任务栏、Alt+Tab 三处共用这一份。
    icon: windowIconFile,
    frame: false,
    // 不能开 transparent：Windows 上透明窗口收不到标题栏双击最大化/还原，
    // 贴边拖拽也不工作。圆角仍由 setShape 裁切，底色跟随主题。
    transparent: false,
    hasShadow: false,
    backgroundColor: panelBackgroundColor(settings.get().theme === 'dark'),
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
    // 尺寸恢复有一帧延迟，延后再裁圆角，否则会按最大化的尺寸裁。
    reshapeAfterRestore(win)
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

  return win
}

app.whenReady().then(async () => {
  // Windows 上不加这句，Notification 根本不弹（任务栏也会显示 electron 而不是应用名）。
  app.setAppUserModelId('com.shaohui.toolset')
  setupMigrateLogStore()
  setupProjectStore()
  setupJenkinsStore()
  setupDbStore()
  setupProxyStore()
  setupClipStore()
  setupIndexStore()
  setupSettingsStore()
  // 剪贴板监听在后面启动，先读一次偏好，第一条提示才会用对样式。
  await settings.load()
  registerIpc()

  // 桌面悬浮收纳盒：读上次的状态，之前是显示的就直接出现（关闭只是隐藏，可再从工具页打开）。
  const initialDesktopConfig = await desktopConfig.readConfig(
    join(app.getPath('userData'), 'desktop-organize-config.json')
  )
  desktopBox.configure({
    file: join(app.getPath('userData'), 'desktop-box.json'),
    theme: () => settings.get().theme,
    organizeRoot: desktop.resolveOrganizeRoot(app.getPath('desktop'), initialDesktopConfig),
    desktopDir: () => app.getPath('desktop')
  })
  await desktopBox.init()

  const win = createWindow()
  panelWindow = win
  win.on('closed', () => {
    if (panelWindow === win) panelWindow = null
  })

  // 托盘与全局快捷键。窗口关掉只是隐藏，只有托盘菜单的「退出」才真退。
  setupTray(win, {
    isClipboardPaused: () => clip.isPaused(),
    toggleClipboard: () => {
      clip.togglePause()
      refreshTrayMenu()
    },
    indexStatus: () => {
      const current = index.status()
      if (current.scanning) return `正在索引：${current.scannedCount} 个文件`
      if (current.builtAt) return `索引：${current.entries} 个文件`
      return '索引：还没建立'
    },
    isDesktopBoxVisible: () => desktopBox.isVisible(),
    toggleDesktopBox: () => {
      void desktopBox.setVisible(!desktopBox.isVisible())
    }
  })
  // 全局呼出热键（默认 Alt+Space 与 Alt+K）按用户配置注册；失败的状态留给设置页展示。
  applyGlobalShortcuts(settings.get().shortcuts)

  /*
   * 剪贴板监听与索引加载。
   *
   * 两件事都异步启动，不挡窗口显示：
   * 索引可能几十万条，同步读会让启动卡好几秒。
   */
  // 复制提示点了动作：收起小窗 -> 唤起主面板 -> 通知主窗口切到对应工具页并带上参数。
  copyHint.setActionHandler((action) => {
    // 直接动作：不打开工具页，立刻在系统里执行。
    if (action.direct) {
      if (action.direct.kind === 'reveal') {
        if (existsSync(action.direct.path)) shell.showItemInFolder(action.direct.path)
      } else {
        clipboard.writeText(action.direct.text)
      }
      return
    }
    if (!action.toolId) return
    showPanel()
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.webContents.send(IPC.panelOpenTool, {
        id: action.toolId,
        params: action.params ?? {}
      })
    }
  })
  void clip.start(
    () => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC.clipChanged, clip.list())
      }
    },
    (text) => maybeShowCopyHint(text)
  )
  void index.load().then(() => {
    refreshTrayMenu()
    const startWatch = (): void => {
      index.startWatching(() => broadcast(IPC.indexProgress, index.status()))
    }
    // 首次启动（还没有索引）或索引太久没更新时后台重扫一次，不打扰用户。
    // 后者补上应用没运行期间发生的变化 —— 监听只在应用活着的时候有效。
    if (!index.status().builtAt || index.isStale()) {
      void index
        .build(() => broadcast(IPC.indexProgress, index.status()))
        .then(() => {
          refreshTrayMenu()
          startWatch()
        })
    } else {
      startWatch()
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

/*
 * 关掉所有窗口不退出：应用靠托盘常驻，剪贴板历史与索引要继续工作。
 * 真正的退出走托盘菜单（tray.ts 里置 quitting 后调 app.quit()）。
 */
app.on('window-all-closed', () => {
  if (isQuitting()) app.quit()
})

app.on('before-quit', () => {
  clip.stop()
  index.stopWatching()
  copyHint.destroy()
  desktopBox.destroy()
  void sshTunnel.stop()
  teardownTray()
})
