import type { CopyHintStyle, Settings, ThemeMode } from '../shared/contract'

/**
 * 本机用户偏好。
 *
 * 存在 userData/settings.json，不引 electron（store 由主进程注入），
 * 这样 sanitizeSettings 能被 node --test 直接测。
 */

/** 默认：亮色主题、复制提示开、卡片样式、没有关掉任何功能（所有开关都是开的）。 */
export const DEFAULT_SETTINGS: Settings = {
  theme: 'light',
  copyHint: true,
  copyHintStyle: 'card',
  disabledTools: []
}

const MAX_DISABLED_TOOLS = 200
const MAX_TOOL_ID_LENGTH = 64

export interface SettingsStore {
  read: () => Promise<unknown>
  write: (value: Settings) => Promise<void>
}

let store: SettingsStore | null = null
let current: Settings = { ...DEFAULT_SETTINGS, disabledTools: [] }

export function useSettingsStore(next: SettingsStore): void {
  store = next
}

/** 关掉的功能列表：只留去重后的合法 id，坏数据不会让首页整片消失。 */
function sanitizeDisabledTools(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const list: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || id.length > MAX_TOOL_ID_LENGTH || seen.has(id)) continue
    seen.add(id)
    list.push(id)
    if (list.length >= MAX_DISABLED_TOOLS) break
  }
  return list
}

function sanitizeTheme(input: unknown): ThemeMode {
  return input === 'dark' ? 'dark' : 'light'
}

/** 容错：缺字段、类型不对、值不认识都回落到默认值（亮色 / 全开），不因为坏配置起不来。 */
export function sanitizeSettings(input: unknown): Settings {
  const value = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const theme = sanitizeTheme(value.theme)
  const copyHint = typeof value.copyHint === 'boolean' ? value.copyHint : DEFAULT_SETTINGS.copyHint
  const style = value.copyHintStyle
  const copyHintStyle: CopyHintStyle =
    style === 'card' || style === 'pill' ? style : DEFAULT_SETTINGS.copyHintStyle
  return {
    theme,
    copyHint,
    copyHintStyle,
    disabledTools: sanitizeDisabledTools(value.disabledTools)
  }
}

function snapshot(value: Settings): Settings {
  return { ...value, disabledTools: [...value.disabledTools] }
}

/** 启动时读一次；文件不存在或损坏都回到默认值。 */
export async function load(): Promise<Settings> {
  try {
    current = sanitizeSettings(store ? await store.read() : null)
  } catch {
    current = { ...DEFAULT_SETTINGS, disabledTools: [] }
  }
  return snapshot(current)
}

export function get(): Settings {
  return snapshot(current)
}

/** 合并 patch 并落盘；只接受认识的字段。 */
export async function update(patch: unknown): Promise<Settings> {
  const change = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  const next: Record<string, unknown> = { ...current }
  if (change.theme === 'light' || change.theme === 'dark') next.theme = change.theme
  if (typeof change.copyHint === 'boolean') next.copyHint = change.copyHint
  if (change.copyHintStyle === 'card' || change.copyHintStyle === 'pill') {
    next.copyHintStyle = change.copyHintStyle
  }
  if (Array.isArray(change.disabledTools)) {
    next.disabledTools = sanitizeDisabledTools(change.disabledTools)
  }
  current = sanitizeSettings(next)
  if (store) {
    try {
      await store.write(snapshot(current))
    } catch {
      // 存不下不影响本次会话，内存里的偏好继续生效。
    }
  }
  return snapshot(current)
}
