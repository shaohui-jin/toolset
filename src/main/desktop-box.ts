import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { BrowserWindow, dialog, screen, shell } from 'electron'
import {
  IPC,
  type DesktopBoxMoveInput,
  type DesktopBoxOpenResult,
  type DesktopBoxState,
  type ThemeMode
} from '../shared/contract.ts'
import {
  BOX_COLLAPSED_HEIGHT,
  BOX_MIN_WIDTH,
  addItemsToPartition,
  addPartition,
  defaultBoxState,
  moveBoxItem,
  removeItemFromPartitions,
  removePartition,
  renamePartition,
  sanitizeBoxState,
  sanitizeBoxTitle,
  sortPartitionByName,
  type DesktopBoxPersisted
} from '../shared/desktop-box-state.ts'
import { buildBoxItems, readShortcutTarget } from './desktop-icons.ts'
import { isQuitting, refreshTrayMenu } from './tray'
import { clampWindowBounds, type WindowRect } from '../shared/window-bounds.ts'

/**
 * 桌面悬浮收纳盒（单窗口多分区）。
 *
 * 独立无边框透明小窗（第三个渲染入口 desktop.html）：可拖动、缩放、折叠、置顶切换；
 * 窗口内分区堆叠，每个分区自己收条目；条目只保存路径引用（不移动原文件），
 * 拖入或用对话框添加，双击打开，× 移出。状态落盘到 userData/desktop-box.json；
 * 关闭按钮只是隐藏，重开应用时 visible 为真才显示。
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

export async function init(): Promise<void> {
  if (!stateFile) return
  bindScreenEvents()
  try {
    const text = await readFile(stateFile, 'utf8')
    state = sanitizeBoxState(JSON.parse(text) as unknown)
  } catch {
    state = sanitizeBoxState(null)
  }
  if (state.visible) ensureWindow()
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

async function snapshotState(): Promise<DesktopBoxState> {
  // 所有分区的条目合并成一次解析：图标会合成一个 PowerShell 批次，不按分区各起一轮。
  const allPaths = state.partitions.flatMap((partition) => partition.items)
  const resolved = await buildBoxItems(allPaths)
  let offset = 0
  const partitions = state.partitions.map((partition) => {
    const items = resolved.slice(offset, offset + partition.items.length)
    offset += partition.items.length
    return { id: partition.id, title: partition.title, items }
  })
  return {
    title: state.title,
    visible: state.visible,
    collapsed: state.collapsed,
    pinned: state.pinned,
    theme: getTheme(),
    partitions
  }
}

async function broadcastState(): Promise<void> {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  win.webContents.send(IPC.desktopBoxChanged, await snapshotState())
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
  const merged = addItemsToPartition(state.partitions, partitionId, valid)
  if (merged.added === 0) return snapshotState()
  state.partitions = merged.partitions
  return commit()
}

export async function pick(input: unknown): Promise<DesktopBoxState> {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const folders = value.kind === 'folders'
  const partitionId = typeof value.partitionId === 'string' ? value.partitionId : ''
  const result = await dialog.showOpenDialog({
    title: folders ? '选择要放进收纳盒的文件夹' : '选择要放进收纳盒的文件',
    properties: folders ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections']
  })
  if (result.canceled || result.filePaths.length === 0) return snapshotState()
  return addToPartition(result.filePaths, partitionId)
}

export async function add(input: unknown): Promise<DesktopBoxState> {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const paths = Array.isArray(value.paths) ? (value.paths as string[]) : []
  const partitionId = typeof value.partitionId === 'string' ? value.partitionId : ''
  return addToPartition(paths, partitionId)
}

export async function remove(input: unknown): Promise<DesktopBoxState> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少路径')
  state.partitions = removeItemFromPartitions(state.partitions, input)
  return commit()
}

export async function moveItem(input: unknown): Promise<DesktopBoxState> {
  if (!input || typeof input !== 'object') throw new Error('参数无效')
  const value = input as Partial<DesktopBoxMoveInput>
  if (typeof value.path !== 'string' || !value.path.trim()) throw new Error('缺少路径')
  if (typeof value.toPartitionId !== 'string') throw new Error('缺少目标分区')
  state.partitions = moveBoxItem(state.partitions, {
    path: value.path,
    toPartitionId: value.toPartitionId,
    index: typeof value.index === 'number' && Number.isFinite(value.index) ? value.index : 0
  })
  return commit()
}

export async function sort(input: unknown): Promise<DesktopBoxState> {
  if (typeof input !== 'string' || !input) throw new Error('缺少分区 id')
  state.partitions = sortPartitionByName(state.partitions, input)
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

export async function openItem(input: unknown): Promise<DesktopBoxOpenResult> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少路径')
  const target = input.trim()
  const known = state.partitions.some((partition) =>
    partition.items.some((item) => item.toLowerCase() === target.toLowerCase())
  )
  if (!known) throw new Error('这个条目不在收纳盒里')
  if (!existsSync(target)) throw new Error('文件不存在，可能已被移动或删除')
  const targetInfo = readShortcutTarget(target)
  const message = await shell.openPath(target)
  if (message) {
    const suffix = targetInfo.target ? `（目标：${targetInfo.target}）` : ''
    throw new Error(`打开失败：${message}${suffix}`)
  }
  return targetInfo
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
