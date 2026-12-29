import type { CopyHintStyle, Settings } from '../shared/contract'

/**
 * 本机用户偏好。
 *
 * 存在 userData/settings.json，不引 electron（store 由主进程注入），
 * 这样 sanitizeSettings 能被 node --test 直接测。
 */

export const DEFAULT_SETTINGS: Settings = {
  copyHint: true,
  copyHintStyle: 'card'
}

export interface SettingsStore {
  read: () => Promise<unknown>
  write: (value: Settings) => Promise<void>
}

let store: SettingsStore | null = null
let current: Settings = { ...DEFAULT_SETTINGS }

export function useSettingsStore(next: SettingsStore): void {
  store = next
}

/** 容错：缺字段、类型不对、值不认识都回落到默认值，不因为坏配置起不来。 */
export function sanitizeSettings(input: unknown): Settings {
  const value = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const copyHint = typeof value.copyHint === 'boolean' ? value.copyHint : DEFAULT_SETTINGS.copyHint
  const style = value.copyHintStyle
  const copyHintStyle: CopyHintStyle =
    style === 'card' || style === 'pill' ? style : DEFAULT_SETTINGS.copyHintStyle
  return { copyHint, copyHintStyle }
}

/** 启动时读一次；文件不存在或损坏都回到默认值。 */
export async function load(): Promise<Settings> {
  try {
    current = sanitizeSettings(store ? await store.read() : null)
  } catch {
    current = { ...DEFAULT_SETTINGS }
  }
  return { ...current }
}

export function get(): Settings {
  return { ...current }
}

/** 合并 patch 并落盘；只接受认识的字段。 */
export async function update(patch: unknown): Promise<Settings> {
  const change = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  const next: Record<string, unknown> = { ...current }
  if (typeof change.copyHint === 'boolean') next.copyHint = change.copyHint
  if (change.copyHintStyle === 'card' || change.copyHintStyle === 'pill') {
    next.copyHintStyle = change.copyHintStyle
  }
  current = sanitizeSettings(next)
  if (store) {
    try {
      await store.write({ ...current })
    } catch {
      // 存不下不影响本次会话，内存里的偏好继续生效。
    }
  }
  return { ...current }
}
