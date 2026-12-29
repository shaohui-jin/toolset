import { BrowserWindow, screen, type Point } from 'electron'
import { join } from 'node:path'
import { IPC, type CopyHintPayload, type CopyHintStyle, type ThemeMode } from '../shared/contract'
import type { ClipAction, ClipHint } from '../shared/clipboard-detect'
import { placeHintWindow, type HintSize } from './copy-hint-pos'

/**
 * 复制提示小窗。
 *
 * 一个无边框、透明、置顶、不抢焦点的小窗口：复制命中后出现在光标旁，
 * 渲染由第二个渲染入口 hint.html 负责，这里管窗口、定位、计时与动作分发。
 *
 * 不抢焦点是硬要求：focusable: false + showInactive()，否则会打断用户
 * 正在打字的程序。小窗拿不到 Esc，靠自动消失、悬停暂停、× 和新复制替换。
 */

const DEFAULT_TIMEOUT = 6000

let win: BrowserWindow | null = null
let loaded = false
let pending: { hint: ClipHint; style: CopyHintStyle; theme: ThemeMode; cursor: Point } | null = null
let current: { payload: CopyHintPayload; actions: ClipAction[]; cursor: Point } | null = null
let onAction: ((action: ClipAction) => void) | null = null

let hideTimer: ReturnType<typeof setTimeout> | null = null
/** 自动消失剩余毫秒。悬停时暂停，移开后从这里接着算。 */
let remaining = DEFAULT_TIMEOUT
let startedAt = 0
let hovering = false

export function setActionHandler(handler: (action: ClipAction) => void): void {
  onAction = handler
}

function clearTimer(): void {
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = null
}

function ensureWindow(): void {
  if (win && !win.isDestroyed()) return
  loaded = false
  const created = new BrowserWindow({
    width: 380,
    height: 96,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  win = created
  created.setAlwaysOnTop(true, 'pop-up-menu')
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.once('did-finish-load', () => {
    if (win !== created) return
    loaded = true
    if (pending) deliver()
  })
  created.on('closed', () => {
    if (win !== created) return
    win = null
    loaded = false
    current = null
    pending = null
    clearTimer()
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void created.loadURL(`${devUrl.replace(/\/$/, '')}/hint.html`)
  } else {
    void created.loadFile(join(__dirname, '../renderer/hint.html'))
  }
}

function deliver(): void {
  if (!pending || !win || win.isDestroyed() || !loaded) return
  const { hint, style, theme, cursor } = pending
  pending = null
  clearTimer()
  hovering = false
  const payload: CopyHintPayload = {
    kind: hint.kind,
    title: hint.shortTitle,
    preview: hint.preview,
    actions: hint.actions.map((action) => action.label),
    style,
    theme,
    timeoutMs: DEFAULT_TIMEOUT
  }
  current = { payload, actions: hint.actions, cursor }
  if (win.isVisible()) win.hide()
  win.webContents.send(IPC.hintShow, payload)
}

/** 复制命中后调用：把内容交给小窗渲染，等它上报尺寸再定位显示。 */
export function show(hint: ClipHint, style: CopyHintStyle, cursor: Point, theme: ThemeMode): void {
  ensureWindow()
  pending = { hint, style, theme, cursor }
  if (loaded) deliver()
}

/** 小窗渲染完上报尺寸：按光标所在屏幕的工作区定位并显示，同时开始自动消失计时。 */
export function layout(raw: unknown): void {
  if (!current || !win || win.isDestroyed()) return
  const size = (raw ?? {}) as Partial<HintSize>
  const width = Math.min(760, Math.max(120, Math.ceil(Number(size.width) || 0)))
  const height = Math.min(320, Math.max(40, Math.ceil(Number(size.height) || 0)))
  const display = screen.getDisplayNearestPoint(current.cursor)
  const pos = placeHintWindow(current.cursor, { width, height }, display.workArea)
  win.setBounds({ x: pos.x, y: pos.y, width, height })
  if (!win.isVisible()) win.showInactive()
  startTimer()
}

function startTimer(): void {
  clearTimer()
  hovering = false
  remaining = current?.payload.timeoutMs ?? DEFAULT_TIMEOUT
  startedAt = Date.now()
  hideTimer = setTimeout(hide, remaining)
}

/** 悬停暂停 / 恢复。重复调用同一状态是幂等的。 */
export function hover(paused: unknown): void {
  const next = Boolean(paused)
  if (!current || !win || next === hovering) return
  if (next) {
    hovering = true
    remaining = Math.max(0, remaining - (Date.now() - startedAt))
    clearTimer()
    return
  }
  hovering = false
  startedAt = Date.now()
  clearTimer()
  hideTimer = setTimeout(hide, remaining)
}

export function hide(): void {
  clearTimer()
  hovering = false
  current = null
  if (win && !win.isDestroyed() && win.isVisible()) win.hide()
}

/** 点击第 index 个动作：先收起小窗，再把动作交给主进程（唤起面板并切页）。 */
export function action(raw: unknown): void {
  const index = Number(raw)
  if (!current || !Number.isInteger(index)) return
  const chosen = current.actions[index]
  if (!chosen) return
  hide()
  onAction?.(chosen)
}

export function destroy(): void {
  clearTimer()
  pending = null
  current = null
  loaded = false
  if (win && !win.isDestroyed()) win.destroy()
  win = null
}
