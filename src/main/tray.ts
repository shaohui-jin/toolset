import { app, BrowserWindow, globalShortcut, Menu, screen, Tray, nativeImage } from 'electron'
import trayIconFile from '../../build/icon.ico?asset'
import type { ShortcutStatus } from '../shared/contract'
import { normalizeAccelerator } from '../shared/shortcuts.ts'

/**
 * 托盘常驻与全局快捷键。
 *
 * 这是应用从「窗口工具」变成「常驻面板」的那一层。
 *
 * 三条取舍：
 *   1. 关窗口只是隐藏，不销毁。销毁再建会把剪贴板监听、文件索引、
 *      系统视图的缓存全丢掉，每次呼出都要重来一遍。
 *   2. 只有托盘菜单里的「退出」才真的 quit。Windows 上用户点叉号的
 *      心理预期是「收起来」，不是「关掉程序」。
 *   3. 呼出时按鼠标所在屏幕居中，而不是主屏。多显示器下按主屏居中
 *      会出现「按了快捷键但窗口在另一块屏」。
 */

/**
 * 呼出时的尺寸。
 *
 * 960 宽是内容区的下限：侧栏占 250，页面左右内边距各 28，
 * 剩下的 654 才够一行放下「端口 + 进程名 + 徽标 + 路径 + 按钮」不换行。
 * 760 时可用宽度只有 454，列表类的行会挤成一团。
 *
 * 数据库页有「表列表 + 筛选 + SQL + 结果表」四列结构，960 宽时结果表
 * 只剩不到 500px，列一多就要横向滚动。加宽 200 到 1160，让表格能多看几列。
 */
export const PANEL_WIDTH = 1160
export const PANEL_HEIGHT = 760

/**
 * 呼出时实际用的尺寸。
 *
 * 写死像素在 1366×768 这类小屏上会超出工作区（高度只剩 728），
 * 窗口被裁掉一截还看不到滚动条。所以按工作区收一下，留 40px 边距。
 *
 * 下限和主进程的 minWidth / minHeight 保持一致：给一个比最小值还小的
 * 尺寸，Electron 会按最小值开，居中位置就偏了。
 */
const MIN_WIDTH = 720
const MIN_HEIGHT = 560

/** 主进程创建窗口时用同一组下限，避免两处数字对不上。 */
export const PANEL_MIN_WIDTH = MIN_WIDTH
export const PANEL_MIN_HEIGHT = MIN_HEIGHT

function panelSize(area: Electron.Rectangle): { width: number; height: number } {
  const maxWidth = Math.max(MIN_WIDTH, area.width - 40)
  const maxHeight = Math.max(MIN_HEIGHT, area.height - 40)
  return {
    width: Math.min(PANEL_WIDTH, maxWidth),
    height: Math.min(PANEL_HEIGHT, maxHeight)
  }
}

export interface TrayHooks {
  /** 剪贴板是否在记录。托盘菜单要显示「暂停/继续」。 */
  isClipboardPaused: () => boolean
  toggleClipboard: () => void
  /** 索引状态文案，直接显示在菜单里。 */
  indexStatus: () => string
  /** 桌面悬浮收纳盒是否显示中；托盘菜单文案与快捷键都要用。 */
  isDesktopBoxVisible: () => boolean
  toggleDesktopBox: () => void
}

let tray: Tray | null = null
let panel: BrowserWindow | null = null
let hooks: TrayHooks | null = null
/** 全局热键的注册结果：主呼出 / 备用呼出。 */
let globalStatuses: ShortcutStatus[] = []
/** 是否真的要退出。window-all-closed 与 close 事件都看这个。 */
let quitting = false

/** 全局热键动作（空闲窗口也能用）对应的 id 与名字。 */
const GLOBAL_ACTIONS: { id: string; name: string }[] = [
  { id: 'togglePanel', name: '呼出面板' },
  { id: 'togglePanelBackup', name: '备用呼出键' },
  { id: 'toggleDesktopBox', name: '显示/隐藏桌面收纳盒' }
]

/** 全局热键按下后按动作分发：只有收纳盒开关单独处理，其余都是呼出面板。 */
function runGlobalAction(id: string): void {
  if (id === 'toggleDesktopBox') {
    hooks?.toggleDesktopBox()
    return
  }
  showPanel()
}

export function isQuitting(): boolean {
  return quitting
}

/**
 * 托盘图标。
 *
 * 用 `?asset` 在构建期把 build/icon.ico 收进 out/，而不是运行时去
 * join(app.getAppPath(), 'build', ...)：打包后 app.getAppPath() 指向
 * resources/app.asar，而 package.json 的 files 只收 out/**，build/ 不进包，
 * 运行时拼路径必然读不到，托盘就渲染成一块空白。
 *
 * 不在这里 resize 成 16×16：ICO 里已经有 16/24/32/48 各尺寸帧，
 * 交给系统按当前 DPI 自己挑，硬缩在高 DPI 下会糊。
 */
function trayIcon(): Electron.NativeImage {
  const image = nativeImage.createFromPath(trayIconFile)
  if (image.isEmpty()) {
    // 图标读不到时给一个空图，至少不让 Tray 构造抛错。
    console.error('[tray] 托盘图标读不出来：', trayIconFile)
    return nativeImage.createEmpty()
  }
  return image
}

/**
 * 呼出面板。
 *
 * 只显示与聚焦，不做「再按一次隐藏」：全局热键是「把人叫过来」的入口，
 * 按两次却消失会让人以为第一次没生效。隐藏交给窗口的关闭按钮。
 * 已经可见时不重置位置与尺寸，只把它提到前台。
 */
export function showPanel(): void {
  if (!panel || panel.isDestroyed()) return
  if (panel.isMinimized()) panel.restore()
  if (!panel.isVisible()) {
    // 按鼠标所在屏幕居中。多显示器下这个差别很明显。
    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor)
    const area = display.workArea
    const { width, height } = panelSize(area)
    const x = Math.round(area.x + (area.width - width) / 2)
    const y = Math.round(area.y + (area.height - height) / 2)

    panel.setBounds({ x, y, width, height })
    panel.show()
  }
  panel.focus()
}

export function hidePanel(): void {
  if (!panel || panel.isDestroyed()) return
  panel.hide()
}

function rebuildMenu(): void {
  if (!tray || !hooks) return

  const paused = hooks.isClipboardPaused()
  const primary =
    globalStatuses.find((item) => item.id === 'togglePanel' && item.registered) ??
    globalStatuses.find((item) => item.registered)
  const boxVisible = hooks.isDesktopBoxVisible()
  const menu = Menu.buildFromTemplate([
    { label: '打开面板', accelerator: primary?.accelerator || undefined, click: showPanel },
    {
      label: boxVisible ? '隐藏桌面收纳盒' : '显示桌面收纳盒',
      click: () => {
        hooks?.toggleDesktopBox()
        rebuildMenu()
      }
    },
    { type: 'separator' },
    {
      label: paused ? '继续记录剪贴板' : '暂停记录剪贴板',
      click: () => {
        hooks?.toggleClipboard()
        // 菜单项文案要跟着变，重建一次。
        rebuildMenu()
      }
    },
    { label: hooks.indexStatus(), enabled: false },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        quitting = true
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
  tray.setToolTip('工具集')
}

/**
 * 应用全局热键（主呼出 + 备用呼出）。
 *
 * 每次改快捷键都会全部重新注册：先 unregisterAll 再逐个试。
 * 注册失败不抛错，把结果写进 status 让设置页标红 —— `Alt+Space` 在很多
 * Windows 机器上被输入法或其它启动器占用，这是要让人看见的状态。
 */
export function applyGlobalShortcuts(bindings: Record<string, string>): ShortcutStatus[] {
  globalShortcut.unregisterAll()
  const statuses: ShortcutStatus[] = []
  const claimed = new Map<string, string>()
  for (const action of GLOBAL_ACTIONS) {
    const raw = typeof bindings[action.id] === 'string' ? bindings[action.id]!.trim() : ''
    if (!raw) {
      statuses.push({ id: action.id, accelerator: '', registered: false, error: null })
      continue
    }
    const accel = normalizeAccelerator(raw)
    if (!accel) {
      statuses.push({
        id: action.id,
        accelerator: raw,
        registered: false,
        error: '快捷键格式无效'
      })
      continue
    }
    const duplicateOf = claimed.get(accel)
    if (duplicateOf) {
      statuses.push({
        id: action.id,
        accelerator: accel,
        registered: false,
        error: `与「${duplicateOf}」重复`
      })
      continue
    }
    let ok = false
    try {
      ok = globalShortcut.register(accel, () => runGlobalAction(action.id))
    } catch {
      ok = false
    }
    if (ok) {
      claimed.set(accel, action.name)
      statuses.push({ id: action.id, accelerator: accel, registered: true, error: null })
    } else {
      statuses.push({
        id: action.id,
        accelerator: accel,
        registered: false,
        error: '注册失败：可能已被系统或其他程序占用'
      })
    }
  }
  globalStatuses = statuses
  rebuildMenu()
  return shortcutStatus()
}

/** 最近一次全局热键注册结果（供设置页显示）。 */
export function shortcutStatus(): ShortcutStatus[] {
  return globalStatuses.map((item) => ({ ...item }))
}

export function setupTray(window: BrowserWindow, trayHooks: TrayHooks): void {
  panel = window
  hooks = trayHooks

  tray = new Tray(trayIcon())
  rebuildMenu()

  // 点托盘图标直接开面板，比右键再选快一步。
  tray.on('click', showPanel)

  /*
   * 关窗口改成隐藏。
   *
   * 注意不能用「close 里 preventDefault」那种写法：那会让托盘菜单的
   * 「退出」也走同一条路，最后谁也退不掉。这里靠 quitting 标志区分。
   */
  window.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    hidePanel()
  })
}

/** 退出前清干净。不注销快捷键的话，重装/重启后那个键会一直被占着。 */
export function teardownTray(): void {
  globalShortcut.unregisterAll()
  globalStatuses = []
  tray?.destroy()
  tray = null
  panel = null
  hooks = null
}

/** 让托盘菜单里的「索引状态」能刷新。索引进度变化时调用。 */
export function refreshTrayMenu(): void {
  rebuildMenu()
}
