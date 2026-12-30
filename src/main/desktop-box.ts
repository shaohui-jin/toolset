import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { BrowserWindow, dialog, screen, shell } from 'electron'
import { IPC, type DesktopBoxState, type ThemeMode } from '../shared/contract.ts'
import {
  BOX_COLLAPSED_HEIGHT,
  BOX_MIN_WIDTH,
  addBoxItems,
  defaultBoxState,
  removeBoxItem,
  sanitizeBoxState,
  type DesktopBoxPersisted
} from '../shared/desktop-box-state.ts'
import { buildBoxItems } from './desktop-icons.ts'
import { isQuitting } from './tray'

/**
 * 桌面悬浮收纳盒。
 *
 * 独立无边框透明小窗（第三个渲染入口 desktop.html）：可拖动、缩放、折叠、置顶切换；
 * 条目只保存路径引用（不移动原文件），拖入或用对话框添加，双击打开，× 移出。
 * 状态落盘到 userData/desktop-box.json；关闭按钮只是隐藏，重开应用时 visible 为真才显示。
 */

let stateFile = ''
let getTheme: () => ThemeMode = () => 'light'
let state: DesktopBoxPersisted = defaultBoxState()
let win: BrowserWindow | null = null
let loaded = false
let destroying = false
let saveTimer: ReturnType<typeof setTimeout> | undefined

export function configure(options: { file: string; theme: () => ThemeMode }): void {
  stateFile = options.file
  getTheme = options.theme
}

export async function init(): Promise<void> {
  if (!stateFile) return
  try {
    const text = await readFile(stateFile, 'utf8')
    state = sanitizeBoxState(JSON.parse(text) as unknown)
  } catch {
    state = sanitizeBoxState(null)
  }
  if (state.visible) ensureWindow()
}

function resolveBounds(): { x: number; y: number; width: number; height: number } {
  const width = Math.max(BOX_MIN_WIDTH, Math.round(state.bounds.width))
  const height = state.collapsed ? BOX_COLLAPSED_HEIGHT : Math.max(80, state.expandedHeight)
  const displays = screen.getAllDisplays()
  const onScreen = displays.some((display) => {
    const area = display.workArea
    const x = state.bounds.x + 48
    const y = state.bounds.y + 20
    return x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height
  })
  if (onScreen) {
    return { x: Math.round(state.bounds.x), y: Math.round(state.bounds.y), width, height }
  }
  const area = screen.getPrimaryDisplay().workArea
  return {
    x: Math.round(area.x + area.width - width - 24),
    y: Math.round(area.y + 48),
    width,
    height
  }
}

function scheduleBoundsSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    if (!win || win.isDestroyed()) return
    const bounds = win.getBounds()
    state.bounds = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: state.collapsed ? state.expandedHeight : bounds.height
    }
    if (!state.collapsed) state.expandedHeight = Math.max(80, bounds.height)
    saveState()
  }, 300)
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
  created.on('move', scheduleBoundsSave)
  created.on('resize', scheduleBoundsSave)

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
  return {
    title: state.title,
    visible: state.visible,
    collapsed: state.collapsed,
    pinned: state.pinned,
    theme: getTheme(),
    items: await buildBoxItems(state.items)
  }
}

async function broadcastState(): Promise<void> {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  win.webContents.send(IPC.desktopBoxChanged, await snapshotState())
}

export async function getState(): Promise<DesktopBoxState> {
  return snapshotState()
}

export async function setVisible(input: unknown): Promise<DesktopBoxState> {
  const visible = input === true
  state.visible = visible
  if (visible) {
    const created = ensureWindow()
    if (loaded) created.showInactive()
  } else if (win && !win.isDestroyed()) {
    win.hide()
  }
  saveState()
  void broadcastState()
  return snapshotState()
}

export async function pick(input: unknown): Promise<DesktopBoxState> {
  const folders = input === 'folders'
  const result = await dialog.showOpenDialog({
    title: folders ? '选择要放进收纳盒的文件夹' : '选择要放进收纳盒的文件',
    properties: folders ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections']
  })
  if (result.canceled || result.filePaths.length === 0) return snapshotState()
  return add(result.filePaths)
}

export async function add(input: unknown): Promise<DesktopBoxState> {
  const list = Array.isArray(input) ? input : []
  const valid: string[] = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const target = raw.trim()
    if (!target || !isAbsolute(target)) continue
    if (!existsSync(target)) continue
    valid.push(target)
  }
  if (valid.length === 0) throw new Error('没有可添加的文件或文件夹')
  const merged = addBoxItems(state.items, valid)
  state.items = merged.items
  saveState()
  void broadcastState()
  return snapshotState()
}

export async function remove(input: unknown): Promise<DesktopBoxState> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少路径')
  state.items = removeBoxItem(state.items, input)
  saveState()
  void broadcastState()
  return snapshotState()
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

export async function openItem(input: unknown): Promise<null> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少路径')
  const target = input.trim()
  const known = state.items.some((item) => item.toLowerCase() === target.toLowerCase())
  if (!known) throw new Error('这个条目不在收纳盒里')
  if (!existsSync(target)) throw new Error('文件不存在，可能已被移动或删除')
  const message = await shell.openPath(target)
  if (message) throw new Error(`打开失败：${message}`)
  return null
}

export function refreshTheme(): void {
  void broadcastState()
}

export function destroy(): void {
  destroying = true
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = undefined
  if (win && !win.isDestroyed()) win.destroy()
  win = null
  loaded = false
}
