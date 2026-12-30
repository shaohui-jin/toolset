/**
 * 快捷键注册表与匹配 / 冲突检查。
 *
 * 纯函数，不引 electron 也不依赖 DOM：主进程用它校验全局热键与落盘，
 * 渲染进程用它匹配按键、录制新快捷键和检查冲突，node --test 直接测。
 *
 * 约定：
 *   - 一个动作一个绑定，形如 `Ctrl+K`、`Alt+Space`、`Ctrl+,`；空串表示禁用。
 *   - 至少带 Ctrl 或 Alt 之一，避免把普通打字键设成快捷键。
 *   - 全局 / 面板级与页面级分开看冲突：不同页面可以共用同一个组合（如两处都用
 *     Ctrl+Enter），同一层内或与全局 / 面板级重复才算冲突。
 */

export type ShortcutScope = 'global' | 'app' | 'file-search' | 'database'

export type ShortcutId =
  | 'togglePanel'
  | 'togglePanelBackup'
  | 'toggleDesktopBox'
  | 'openLauncher'
  | 'openSettings'
  | 'fileReveal'
  | 'sqlExecute'
  | 'sqlComplete'

export interface ShortcutDef {
  id: ShortcutId
  /** 设置页里的小标题，如「全局」「面板」。 */
  group: string
  name: string
  desc: string
  defaultKey: string
  scope: ShortcutScope
}

export const SHORTCUT_DEFS: ShortcutDef[] = [
  {
    id: 'togglePanel',
    group: '全局',
    name: '呼出面板',
    desc: '系统级热键，在其他程序里也生效；只呼出与聚焦，不会把已打开的面板隐藏；默认 Alt+Space',
    defaultKey: 'Alt+Space',
    scope: 'global'
  },
  {
    id: 'togglePanelBackup',
    group: '全局',
    name: '备用呼出键',
    desc: '和主呼出键效果相同，主键被占用时可以改用这一枚',
    defaultKey: 'Alt+K',
    scope: 'global'
  },
  {
    id: 'toggleDesktopBox',
    group: '全局',
    name: '显示/隐藏桌面收纳盒',
    desc: '系统级热键，在任意程序里也能开关桌面悬浮收纳盒；默认未设置',
    defaultKey: '',
    scope: 'global'
  },
  {
    id: 'openLauncher',
    group: '面板',
    name: '打开全局启动器',
    desc: '面板聚焦时打开搜索框，可搜工具、项目、文件等',
    defaultKey: 'Ctrl+K',
    scope: 'app'
  },
  {
    id: 'openSettings',
    group: '面板',
    name: '打开设置',
    desc: '面板聚焦时直接进入设置',
    defaultKey: 'Ctrl+,',
    scope: 'app'
  },
  {
    id: 'fileReveal',
    group: '文件搜索',
    name: '在资源管理器中定位',
    desc: '对选中的文件结果执行；打开文件仍是 Enter',
    defaultKey: 'Ctrl+Enter',
    scope: 'file-search'
  },
  {
    id: 'sqlExecute',
    group: '数据库',
    name: '执行当前 SQL',
    desc: 'SQL 编辑器内执行光标所在语句',
    defaultKey: 'Ctrl+Enter',
    scope: 'database'
  },
  {
    id: 'sqlComplete',
    group: '数据库',
    name: '触发补全',
    desc: 'SQL 编辑器内手动唤出补全面板',
    defaultKey: 'Ctrl+Space',
    scope: 'database'
  }
]

export type ShortcutBindings = Record<ShortcutId, string>

export const SHORTCUT_IDS = SHORTCUT_DEFS.map((item) => item.id)

export function defaultShortcuts(): ShortcutBindings {
  const out = {} as ShortcutBindings
  for (const def of SHORTCUT_DEFS) out[def.id] = def.defaultKey
  return out
}

export function shortcutDef(id: string): ShortcutDef | undefined {
  return SHORTCUT_DEFS.find((item) => item.id === id)
}

const KEY_ALIASES: Record<string, string> = {
  SPACE: 'Space',
  ENTER: 'Enter',
  RETURN: 'Enter',
  ESC: 'Escape',
  ESCAPE: 'Escape',
  TAB: 'Tab',
  BACKSPACE: 'Backspace',
  DELETE: 'Delete',
  DEL: 'Delete',
  INSERT: 'Insert',
  HOME: 'Home',
  END: 'End',
  PAGEUP: 'PageUp',
  PAGEDOWN: 'PageDown',
  UP: 'Up',
  DOWN: 'Down',
  LEFT: 'Left',
  RIGHT: 'Right',
  COMMA: ',',
  ',': ','
}

function normalizeKeyToken(token: string): string | null {
  const text = token.trim()
  if (!text) return null
  const upper = text.toUpperCase()
  if (KEY_ALIASES[upper]) return KEY_ALIASES[upper]!
  if (/^[A-Z]$/.test(upper)) return upper
  if (/^[0-9]$/.test(upper)) return upper
  const fn = upper.match(/^F([1-9]|1[0-2])$/)
  if (fn) return `F${fn[1]}`
  return null
}

/**
 * 把用户 / 配置文件里的快捷键字符串规范成统一格式；不合法返回 null。
 *
 * 规范格式：修饰键按 Ctrl、Alt、Shift 顺序排前，键名结尾，如 `Ctrl+Alt+K`。
 * 空串不在这里处理（它代表「禁用」）；校验器会单独接受。
 */
export function normalizeAccelerator(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const parts = text.split('+').map((part) => part.trim())
  if (parts.length < 2) return null
  const key = normalizeKeyToken(parts[parts.length - 1] ?? '')
  if (!key) return null

  const mods = new Set<string>()
  for (const token of parts.slice(0, -1)) {
    const lower = token.toLowerCase()
    let mod: string | null = null
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmdorctrl') mod = 'Ctrl'
    else if (lower === 'alt' || lower === 'option') mod = 'Alt'
    else if (lower === 'shift') mod = 'Shift'
    if (!mod || mods.has(mod)) return null
    mods.add(mod)
  }
  // 必须带 Ctrl 或 Alt：避免单独 Shift + 字母 / 功能键把正常打字也拦掉。
  if (!mods.has('Ctrl') && !mods.has('Alt')) return null
  const ordered: string[] = []
  if (mods.has('Ctrl')) ordered.push('Ctrl')
  if (mods.has('Alt')) ordered.push('Alt')
  if (mods.has('Shift')) ordered.push('Shift')
  ordered.push(key)
  return ordered.join('+')
}

/** 键名：从键盘事件提取统一键名；不认识返回 null。 */
function keyFromEvent(event: KeyEventLike): string | null {
  const key = event.key ?? ''
  if (key === ' ' || event.code === 'Space') return 'Space'
  if (key === ',' || event.code === 'Comma') return ','
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase()
  if (/^[0-9]$/.test(key)) return key
  const fn = key.match(/^F([1-9]|1[0-2])$/i)
  if (fn) return `F${fn[1]}`
  const map: Record<string, string> = {
    Enter: 'Enter',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Escape: 'Escape'
  }
  return map[key] ?? null
}

export interface KeyEventLike {
  key: string
  code?: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

/** 把键盘事件转成规范快捷键；没有 Ctrl / Alt 或不认识的键返回 null。 */
export function eventToAccelerator(event: KeyEventLike): string | null {
  const key = keyFromEvent(event)
  if (!key) return null
  // Meta 在 Windows 上基本被系统占用；沿用原来 Ctrl / Meta 一视同仁的做法。
  const ctrl = Boolean(event.ctrlKey || event.metaKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)
  if (!ctrl && !alt) return null
  const mods: string[] = []
  if (ctrl) mods.push('Ctrl')
  if (alt) mods.push('Alt')
  if (shift) mods.push('Shift')
  mods.push(key)
  return mods.join('+')
}

/** 判断一次按键是否命中某个快捷键；绑定为空或非法时返回 false。 */
export function matchesShortcut(
  event: KeyEventLike,
  accelerator: string | null | undefined
): boolean {
  if (!accelerator) return false
  const normalized = normalizeAccelerator(accelerator)
  if (!normalized) return false
  return eventToAccelerator(event) === normalized
}

/** 容错：未知 id、非法值、旧配置缺字段都回到默认；空串表示用户主动禁用。 */
export function sanitizeShortcuts(input: unknown): ShortcutBindings {
  const value = (
    input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  ) as Record<string, unknown>
  const out = defaultShortcuts()
  for (const def of SHORTCUT_DEFS) {
    const raw = value[def.id]
    if (typeof raw !== 'string') continue
    if (raw.trim() === '') {
      out[def.id] = ''
      continue
    }
    const normalized = normalizeAccelerator(raw)
    if (normalized) out[def.id] = normalized
  }
  return out
}

/** 把 patch 合并进当前绑定：空串（禁用）与合法组合都接受，非法值忽略。 */
export function mergeShortcuts(current: ShortcutBindings, patch: unknown): ShortcutBindings {
  const out: ShortcutBindings = { ...current }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out
  const value = patch as Record<string, unknown>
  for (const def of SHORTCUT_DEFS) {
    if (!Object.prototype.hasOwnProperty.call(value, def.id)) continue
    const raw = value[def.id]
    if (typeof raw !== 'string') continue
    if (raw.trim() === '') {
      out[def.id] = ''
      continue
    }
    const normalized = normalizeAccelerator(raw)
    if (normalized) out[def.id] = normalized
  }
  return out
}

function isShellScope(def: ShortcutDef): boolean {
  return def.scope === 'global' || def.scope === 'app'
}

/** 两个动作是否会同时生效：全局 / 面板层与任何动作冲突；页面内只在同一页内冲突。 */
export function scopesClash(a: ShortcutDef, b: ShortcutDef): boolean {
  if (isShellScope(a) || isShellScope(b)) return true
  return a.scope === b.scope
}

/** 给某个动作设新键时，找会冲突的另一个动作；没有冲突返回 null。 */
export function findShortcutConflict(
  id: ShortcutId,
  accelerator: string,
  bindings: ShortcutBindings
): ShortcutDef | null {
  const normalized = normalizeAccelerator(accelerator)
  if (!normalized) return null
  const self = shortcutDef(id)
  if (!self) return null
  for (const other of SHORTCUT_DEFS) {
    if (other.id === id) continue
    const bound = normalizeAccelerator(bindings[other.id] ?? '')
    if (bound !== normalized) continue
    if (scopesClash(self, other)) return other
  }
  return null
}

/** 列出当前所有绑定里的冲突：id → 与它冲突的动作列表。 */
export function shortcutConflicts(
  bindings: ShortcutBindings
): Partial<Record<ShortcutId, ShortcutDef[]>> {
  const out: Partial<Record<ShortcutId, ShortcutDef[]>> = {}
  for (let i = 0; i < SHORTCUT_DEFS.length; i++) {
    const a = SHORTCUT_DEFS[i]!
    const accelA = normalizeAccelerator(bindings[a.id] ?? '')
    if (!accelA) continue
    for (let j = i + 1; j < SHORTCUT_DEFS.length; j++) {
      const b = SHORTCUT_DEFS[j]!
      const accelB = normalizeAccelerator(bindings[b.id] ?? '')
      if (!accelB || accelA !== accelB) continue
      if (!scopesClash(a, b)) continue
      ;(out[a.id] ??= []).push(b)
      ;(out[b.id] ??= []).push(a)
    }
  }
  return out
}

/** 把 `Ctrl+Shift+K` 拆成 [`Ctrl`,`Shift`,`K`]，给界面画按键帽用。 */
export function splitAccelerator(accelerator: string | null | undefined): string[] {
  if (!accelerator) return []
  const normalized = normalizeAccelerator(accelerator)
  if (!normalized) return []
  return normalized.split('+')
}
