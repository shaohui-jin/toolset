import type { CopyHintKind, CopyHintStyle, Settings, ThemeMode } from '../shared/contract.ts'
import { defaultShortcuts, mergeShortcuts, sanitizeShortcuts } from '../shared/shortcuts.ts'

/**
 * 本机用户偏好。
 *
 * 存在 userData/settings.json，不引 electron（store 由主进程注入），
 * 这样 sanitizeSettings 能被 node --test 直接测。
 */

/** 复制提示支持的内容类型；默认全部勾选开启。 */
const HINT_KINDS: CopyHintKind[] = [
  'json',
  'xml',
  'jwt',
  'url',
  'target',
  'path',
  'timestamp',
  'base64',
  'color'
]

function allHintKinds(): Record<CopyHintKind, boolean> {
  return {
    json: true,
    xml: true,
    jwt: true,
    url: true,
    target: true,
    path: true,
    timestamp: true,
    base64: true,
    color: true
  }
}

/** 默认：亮色主题、复制提示开、卡片样式、支持内容全选、没有关掉任何功能（所有开关都是开的）。 */
export const DEFAULT_SETTINGS: Settings = {
  theme: 'light',
  copyHint: true,
  copyHintStyle: 'card',
  copyHintKinds: allHintKinds(),
  disabledTools: [],
  shortcuts: defaultShortcuts()
}

const MAX_DISABLED_TOOLS = 200
const MAX_TOOL_ID_LENGTH = 64

export interface SettingsStore {
  read: () => Promise<unknown>
  write: (value: Settings) => Promise<void>
}

let store: SettingsStore | null = null
let current: Settings = snapshot(DEFAULT_SETTINGS)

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

/**
 * 支持的内容类型：逐项只认 boolean，缺字段、类型不对都按「勾选开启」处理。
 *
 * 这样旧配置文件和以后新增的类型默认都是开启的，不会因为漏字段把提醒关掉。
 */
function sanitizeHintKinds(input: unknown): Record<CopyHintKind, boolean> {
  const value = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out = allHintKinds()
  for (const kind of HINT_KINDS) {
    if (typeof value[kind] === 'boolean') out[kind] = value[kind]
  }
  return out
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
    copyHintKinds: sanitizeHintKinds(value.copyHintKinds),
    disabledTools: sanitizeDisabledTools(value.disabledTools),
    shortcuts: sanitizeShortcuts(value.shortcuts)
  }
}

function snapshot(value: Settings): Settings {
  return {
    ...value,
    copyHintKinds: { ...value.copyHintKinds },
    disabledTools: [...value.disabledTools],
    shortcuts: { ...value.shortcuts }
  }
}

/** 启动时读一次；文件不存在或损坏都回到默认值。 */
export async function load(): Promise<Settings> {
  try {
    current = sanitizeSettings(store ? await store.read() : null)
  } catch {
    current = snapshot(DEFAULT_SETTINGS)
  }
  return snapshot(current)
}

export function get(): Settings {
  return snapshot(current)
}

/** 合并 patch 并落盘；只接受认识的字段。 */
export async function update(patch: unknown): Promise<Settings> {
  const change = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  const next: Record<string, unknown> = { ...current, copyHintKinds: { ...current.copyHintKinds } }
  if (change.theme === 'light' || change.theme === 'dark') next.theme = change.theme
  if (typeof change.copyHint === 'boolean') next.copyHint = change.copyHint
  if (change.copyHintStyle === 'card' || change.copyHintStyle === 'pill') {
    next.copyHintStyle = change.copyHintStyle
  }
  if (
    change.copyHintKinds &&
    typeof change.copyHintKinds === 'object' &&
    !Array.isArray(change.copyHintKinds)
  ) {
    const patchKinds = change.copyHintKinds as Record<string, unknown>
    const merged: Record<string, unknown> = { ...current.copyHintKinds }
    for (const kind of HINT_KINDS) {
      if (typeof patchKinds[kind] === 'boolean') merged[kind] = patchKinds[kind]
    }
    next.copyHintKinds = merged
  }
  if (Array.isArray(change.disabledTools)) {
    next.disabledTools = sanitizeDisabledTools(change.disabledTools)
  }
  if (
    change.shortcuts &&
    typeof change.shortcuts === 'object' &&
    !Array.isArray(change.shortcuts)
  ) {
    next.shortcuts = mergeShortcuts(current.shortcuts, change.shortcuts)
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
