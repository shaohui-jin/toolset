import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { spawn } from 'node:child_process'
import { BrowserWindow, screen, shell } from 'electron'
import {
  IPC,
  type DesktopBoxItem,
  type DesktopBoxMoveInput,
  type DesktopBoxOpenResult,
  type DesktopBoxState,
  type ThemeMode
} from '../shared/contract.ts'
import {
  BOX_COLLAPSED_HEIGHT,
  BOX_MAX_ITEMS,
  BOX_MIN_WIDTH,
  BOX_STATE_VERSION,
  addEntriesToPartition,
  addPartition,
  defaultBoxState,
  moveBoxEntry,
  nextEntryIds,
  removeEntryFromPartitions,
  removePartition,
  renameEntryInPartitions,
  renamePartition,
  sanitizeBoxState,
  sanitizeBoxTitle,
  type DesktopBoxEntry,
  type DesktopBoxPersisted
} from '../shared/desktop-box-state.ts'
import { normalizeIconDataUrls, readShortcutTarget, resolveBoxIcons } from './desktop-icons.ts'
import { sanitizeLaunchEnv } from '../shared/launch-env.ts'
import { isQuitting, refreshTrayMenu } from './tray'
import { clampWindowBounds, type WindowRect } from '../shared/window-bounds.ts'

/**
 * 桌面悬浮收纳盒（单窗口多分区，记录模型）。
 *
 * 独立无边框透明小窗（第三个渲染入口 desktop.html）：可拖动、缩放、折叠、置顶切换；
 * 窗口内分区堆叠，每个分区自己收条目。
 *
 * 条目是自包含记录：加入时快照显示名、图标、以及快捷方式解析后的实际打开位置（.lnk 目标与参数、
 * .url 地址或普通路径），落盘到 userData/desktop-box.json。之后：
 *   - 打开直接用记录里的 target，不再读桌面上的原快捷方式，桌面删掉/改名都不影响；
 *   - 重命名只改盒内显示名，移出只删记录，都不碰桌面文件；
 *   - 旧版只存路径的数据在 init 时自动迁移并补全目标与图标后写回。
 */

let stateFile = ''
let getTheme: () => ThemeMode = () => 'light'
let state: DesktopBoxPersisted = defaultBoxState()
let win: BrowserWindow | null = null
let loaded = false
let destroying = false
let saveTimer: ReturnType<typeof setTimeout> | undefined
let clamping = false
let screenEventsBound = false

export function configure(options: { file: string; theme: () => ThemeMode }): void {
  stateFile = options.file
  getTheme = options.theme
}

function createEntry(path: string, id: string, icon: string | null): DesktopBoxEntry {
  const info = readShortcutTarget(path)
  const entry: DesktopBoxEntry = {
    id,
    path,
    name: basename(path) || path,
    target: info.target ?? path,
    icon
  }
  if (info.targetArgs) entry.targetArgs = info.targetArgs
  if (info.targetKind === 'url') entry.targetKind = 'url'
  return entry
}

/** 旧版迁移来的记录缺 target/图标：批量解析一次并去掉 resolved 标记。 */
async function resolvePendingEntries(): Promise<boolean> {
  const pending: DesktopBoxEntry[] = []
  for (const partition of state.partitions) {
    for (const entry of partition.entries) {
      if (entry.resolved === false) pending.push(entry)
    }
  }
  if (pending.length === 0) return false
  const icons = await resolveBoxIcons(pending.map((entry) => entry.path))
  for (const entry of pending) {
    const info = readShortcutTarget(entry.path)
    if (info.target) entry.target = info.target
    if (info.targetArgs) entry.targetArgs = info.targetArgs
    if (info.targetKind === 'url') entry.targetKind = 'url'
    const icon = icons.get(entry.path)
    if (icon) entry.icon = icon
    delete entry.resolved
  }
  return true
}

/** 旧版（v2）存的图标还是未归一化的原始图：批量裁边缩放后回写，迁移只做一次（版本随之升到 v3）。 */
async function normalizeStoredIcons(): Promise<void> {
  const urls: string[] = []
  for (const partition of state.partitions) {
    for (const entry of partition.entries) {
      if (typeof entry.icon === 'string' && entry.icon.startsWith('data:image/png;base64,')) {
        urls.push(entry.icon)
      }
    }
  }
  if (urls.length === 0) return
  const normalized = await normalizeIconDataUrls(urls)
  if (normalized.size === 0) return
  for (const partition of state.partitions) {
    for (const entry of partition.entries) {
      if (typeof entry.icon !== 'string') continue
      const next = normalized.get(entry.icon)
      if (next) entry.icon = next
    }
  }
}

export async function init(): Promise<void> {
  if (!stateFile) return
  bindScreenEvents()
  let loadedVersion = 0
  try {
    const text = await readFile(stateFile, 'utf8')
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object') {
      const rawVersion = (parsed as { version?: unknown }).version
      if (typeof rawVersion === 'number') loadedVersion = rawVersion
    }
    state = sanitizeBoxState(parsed)
  } catch {
    state = sanitizeBoxState(null)
  }
  let changed = await resolvePendingEntries()
  if (loadedVersion > 0 && loadedVersion < BOX_STATE_VERSION) {
    await normalizeStoredIcons()
    // 版本号升到当前值本身就需落盘（即使没有可归一化的图标）
    changed = true
  }
  // 每次启动都把收纳盒显示在桌面：上次点 × 隐藏后，重启仍应能直接看到它
  if (!state.visible) {
    state.visible = true
    changed = true
  }
  if (changed) saveState()
  ensureWindow()
}

/** 托盘与全局快捷键用：当前是否显示。 */
export function isVisible(): boolean {
  return state.visible
}

function workAreas(): WindowRect[] {
  return screen.getAllDisplays().map((display) => display.workArea)
}

function boxMinSize(): { minWidth: number; minHeight: number } {
  return { minWidth: BOX_MIN_WIDTH, minHeight: BOX_COLLAPSED_HEIGHT }
}

function resolveBounds(): WindowRect {
  const width = Math.max(BOX_MIN_WIDTH, Math.round(state.bounds.width))
  const height = state.collapsed ? BOX_COLLAPSED_HEIGHT : Math.max(80, state.expandedHeight)
  const raw: WindowRect = {
    x: Math.round(state.bounds.x),
    y: Math.round(state.bounds.y),
    width,
    height
  }
  return clampWindowBounds(raw, workAreas(), boxMinSize())
}

/** 窗口移动/缩放/展开后把矩形收回工作区；重入保护避免 setBounds 再次触发 move。 */
function constrainWindowBounds(): void {
  if (!win || win.isDestroyed() || clamping) return
  const current = win.getBounds()
  const next = clampWindowBounds(current, workAreas(), boxMinSize())
  if (
    next.x === current.x &&
    next.y === current.y &&
    next.width === current.width &&
    next.height === current.height
  ) {
    return
  }
  clamping = true
  try {
    win.setBounds(next)
  } finally {
    clamping = false
  }
}

function captureBounds(): void {
  if (!win || win.isDestroyed()) return
  const bounds = win.getBounds()
  state.bounds = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: state.collapsed ? state.expandedHeight : bounds.height
  }
  if (!state.collapsed) state.expandedHeight = Math.max(80, bounds.height)
}

function scheduleBoundsSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    if (!win || win.isDestroyed()) return
    constrainWindowBounds()
    captureBounds()
    saveState()
  }, 300)
}

function onDisplayChanged(): void {
  constrainWindowBounds()
  scheduleBoundsSave()
}

function bindScreenEvents(): void {
  if (screenEventsBound) return
  screenEventsBound = true
  screen.on('display-removed', onDisplayChanged)
  screen.on('display-metrics-changed', onDisplayChanged)
}

function unbindScreenEvents(): void {
  if (!screenEventsBound) return
  screenEventsBound = false
  screen.removeListener('display-removed', onDisplayChanged)
  screen.removeListener('display-metrics-changed', onDisplayChanged)
}

function ensureWindow(): BrowserWindow {
  if (win && !win.isDestroyed()) return win
  const bounds = resolveBounds()
  const created = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: BOX_MIN_WIDTH,
    minHeight: BOX_COLLAPSED_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    resizable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: state.pinned,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  win = created
  loaded = false
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.once('ready-to-show', () => {
    if (win !== created) return
    loaded = true
    constrainWindowBounds()
    if (state.visible) created.showInactive()
    void broadcastState()
  })
  created.webContents.on('did-finish-load', () => {
    if (win === created) void broadcastState()
  })
  created.on('closed', () => {
    if (win !== created) return
    win = null
    loaded = false
  })
  created.on('close', (event) => {
    if (destroying || isQuitting()) return
    event.preventDefault()
    void setVisible(false)
  })
  created.on('move', () => {
    constrainWindowBounds()
    scheduleBoundsSave()
  })
  created.on('resize', () => {
    constrainWindowBounds()
    scheduleBoundsSave()
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void created.loadURL(`${devUrl.replace(/\/$/, '')}/desktop.html`)
  } else {
    void created.loadFile(join(__dirname, '../renderer/desktop.html'))
  }
  return created
}

function saveState(): void {
  if (!stateFile) return
  const snapshot = JSON.stringify(state, null, 2)
  mkdir(dirname(stateFile), { recursive: true })
    .then(() => writeFile(stateFile, snapshot, 'utf8'))
    .catch(() => undefined)
}

function toRuntimeItem(entry: DesktopBoxEntry): DesktopBoxItem {
  const isUrl = entry.targetKind === 'url'
  const target = entry.target || entry.path
  const exists = isUrl || existsSync(target)
  return {
    id: entry.id,
    path: entry.path,
    name: entry.name,
    target,
    ...(entry.targetArgs ? { targetArgs: entry.targetArgs } : {}),
    ...(isUrl ? { targetKind: 'url' as const } : {}),
    exists,
    icon: entry.icon
  }
}

function snapshotState(): DesktopBoxState {
  return {
    title: state.title,
    visible: state.visible,
    collapsed: state.collapsed,
    pinned: state.pinned,
    theme: getTheme(),
    partitions: state.partitions.map((partition) => ({
      id: partition.id,
      title: partition.title,
      items: partition.entries.map(toRuntimeItem)
    }))
  }
}

async function broadcastState(): Promise<void> {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  win.webContents.send(IPC.desktopBoxChanged, snapshotState())
}

async function commit(): Promise<DesktopBoxState> {
  saveState()
  void broadcastState()
  return snapshotState()
}

export async function getState(): Promise<DesktopBoxState> {
  return snapshotState()
}

export async function setVisible(input: unknown): Promise<DesktopBoxState> {
  const visible = input === true
  state.visible = visible
  if (visible) {
    const created = ensureWindow()
    constrainWindowBounds()
    if (loaded) created.showInactive()
  } else if (win && !win.isDestroyed()) {
    win.hide()
  }
  saveState()
  refreshTrayMenu()
  void broadcastState()
  return snapshotState()
}

export async function rename(input: unknown): Promise<DesktopBoxState> {
  if (typeof input !== 'string') return snapshotState()
  state.title = sanitizeBoxTitle(input)
  return commit()
}

function validPaths(rawList: unknown): string[] {
  const list = Array.isArray(rawList) ? rawList : []
  const valid: string[] = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const target = raw.trim()
    if (!target || !isAbsolute(target)) continue
    if (!existsSync(target)) continue
    valid.push(target)
  }
  return valid
}

async function addToPartition(paths: string[], partitionId: string): Promise<DesktopBoxState> {
  const valid = validPaths(paths)
  if (valid.length === 0) throw new Error('没有可添加的文件或文件夹')

  const seen = new Set<string>()
  let total = 0
  for (const partition of state.partitions) {
    for (const entry of partition.entries) {
      seen.add(entry.path.toLowerCase())
      total += 1
    }
  }
  const remaining = Math.max(0, BOX_MAX_ITEMS - total)
  const fresh: string[] = []
  for (const path of valid) {
    if (fresh.length >= remaining) break
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    fresh.push(path)
  }
  if (fresh.length === 0) return snapshotState()

  // 加入时一次性快照：图标批量解析，快捷方式解析出实际打开目标；之后不再依赖来源文件。
  const icons = await resolveBoxIcons(fresh)
  const ids = nextEntryIds(state.partitions, fresh.length)
  const entries = fresh.map((path, index) =>
    createEntry(path, ids[index]!, icons.get(path) ?? null)
  )
  const merged = addEntriesToPartition(state.partitions, partitionId, entries)
  if (merged.added === 0) return snapshotState()
  state.partitions = merged.partitions
  return commit()
}

export async function add(input: unknown): Promise<DesktopBoxState> {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const paths = Array.isArray(value.paths) ? (value.paths as string[]) : []
  const partitionId = typeof value.partitionId === 'string' ? value.partitionId : ''
  return addToPartition(paths, partitionId)
}

export async function remove(input: unknown): Promise<DesktopBoxState> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少条目 id')
  state.partitions = removeEntryFromPartitions(state.partitions, input)
  return commit()
}

export async function renameItem(input: unknown): Promise<DesktopBoxState> {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  if (typeof value.id !== 'string' || !value.id.trim()) throw new Error('缺少条目 id')
  state.partitions = renameEntryInPartitions(
    state.partitions,
    value.id,
    typeof value.name === 'string' ? value.name : ''
  )
  return commit()
}

export async function moveItem(input: unknown): Promise<DesktopBoxState> {
  if (!input || typeof input !== 'object') throw new Error('参数无效')
  const value = input as Partial<DesktopBoxMoveInput>
  if (typeof value.id !== 'string' || !value.id.trim()) throw new Error('缺少条目 id')
  if (typeof value.toPartitionId !== 'string') throw new Error('缺少目标分区')
  state.partitions = moveBoxEntry(state.partitions, {
    id: value.id,
    toPartitionId: value.toPartitionId,
    index: typeof value.index === 'number' && Number.isFinite(value.index) ? value.index : 0
  })
  return commit()
}

export async function createPartition(): Promise<DesktopBoxState> {
  const result = addPartition(state.partitions)
  state.partitions = result.partitions
  return commit()
}

export async function renamePartitionTitle(input: unknown): Promise<DesktopBoxState> {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  if (typeof value.id !== 'string' || !value.id) throw new Error('缺少分区 id')
  const title = typeof value.title === 'string' ? value.title : ''
  state.partitions = renamePartition(state.partitions, value.id, title)
  return commit()
}

export async function deletePartition(input: unknown): Promise<DesktopBoxState> {
  if (typeof input !== 'string' || !input) throw new Error('缺少分区 id')
  state.partitions = removePartition(state.partitions, input)
  return commit()
}

export async function setCollapsed(input: unknown): Promise<DesktopBoxState> {
  const collapsed = input === true
  if (state.collapsed !== collapsed) {
    state.collapsed = collapsed
    if (win && !win.isDestroyed()) {
      const bounds = win.getBounds()
      if (collapsed) {
        state.expandedHeight = Math.max(80, bounds.height)
        win.setBounds({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: BOX_COLLAPSED_HEIGHT
        })
      } else {
        win.setBounds({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: Math.max(80, state.expandedHeight)
        })
      }
      constrainWindowBounds()
      captureBounds()
    }
    saveState()
  }
  void broadcastState()
  return snapshotState()
}

export async function setPinned(input: unknown): Promise<DesktopBoxState> {
  state.pinned = input !== false
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(state.pinned)
  saveState()
  void broadcastState()
  return snapshotState()
}

function findEntry(id: string): DesktopBoxEntry | undefined {
  for (const partition of state.partitions) {
    const found = partition.entries.find((entry) => entry.id === id)
    if (found) return found
  }
  return undefined
}

/**
 * 以记录的目标直接启动（不经由桌面 .lnk）。
 *
 * 两个细节都对齐资源管理器双击的行为：
 *   1. 环境变量走 sanitizeLaunchEnv：dev 模式下本进程带 ELECTRON_RENDERER_URL，
 *      原样传给同样是 Electron 的应用会让它误以为自己在开发模式，转而去加载
 *      我们的 dev server（窗口里显示出工具集的页面）；
 *   2. -WorkingDirectory 给目标所在目录，缺省会继承本进程的工作目录。
 */
function launchTarget(target: string, args?: string): Promise<string> {
  if (process.platform !== 'win32') return shell.openPath(target)
  return new Promise((resolve) => {
    const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`
    const workDir = statSync(target).isDirectory() ? target : dirname(target)
    let command = `Start-Process -FilePath ${quote(target)} -WorkingDirectory ${quote(workDir)}`
    if (args) command += ` -ArgumentList ${quote(args)}`
    let child: ReturnType<typeof spawn> | null = null
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true,
        stdio: 'ignore',
        env: sanitizeLaunchEnv(process.env)
      })
    } catch {
      child = null
    }
    if (!child) {
      resolve('启动失败')
      return
    }
    const running = child
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        running.kill()
      } catch {
        // 进程可能已经退出
      }
      resolve('启动超时')
    }, 10000)
    const finish = (message: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(message)
    }
    running.on('error', (error) => finish(error.message))
    running.on('close', (code) => finish(code === 0 ? '' : `退出码 ${String(code)}`))
  })
}

export async function openItem(input: unknown): Promise<DesktopBoxOpenResult> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少条目 id')
  const entry = findEntry(input.trim())
  if (!entry) throw new Error('这个条目不在收纳盒里')

  if (entry.targetKind === 'url') {
    try {
      await shell.openExternal(entry.target)
    } catch (error) {
      throw new Error(`打开失败：${error instanceof Error ? error.message : '无法打开网址'}`)
    }
    return { target: entry.target }
  }

  const target = entry.target || entry.path
  if (!existsSync(target)) throw new Error(`目标不存在：${target}`)
  const message = await launchTarget(target, entry.targetArgs)
  if (message) throw new Error(`打开失败：${message}（目标：${target}）`)
  return {
    target,
    ...(entry.targetArgs ? { targetArgs: entry.targetArgs } : {})
  }
}

export function refreshTheme(): void {
  void broadcastState()
}

export function destroy(): void {
  destroying = true
  unbindScreenEvents()
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = undefined
  if (win && !win.isDestroyed()) win.destroy()
  win = null
  loaded = false
}
