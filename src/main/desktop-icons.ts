import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { app } from 'electron'
import type { DesktopBoxItem } from '../shared/contract.ts'

/**
 * 桌面收纳盒条目的图标：用 Electron 的 app.getFileIcon 拿系统图标（32px），
 * 内存缓存；取不到或文件已不存在时为 null，由界面用占位块兜底。
 */

const cache = new Map<string, string | null>()

export async function fileIconDataUrl(target: string): Promise<string | null> {
  if (cache.has(target)) return cache.get(target) ?? null
  try {
    const image = await app.getFileIcon(target, { size: 'normal' })
    const url = image.isEmpty() ? null : image.toDataURL()
    if (cache.size > 500) cache.clear()
    cache.set(target, url)
    return url
  } catch {
    cache.set(target, null)
    return null
  }
}

export async function buildBoxItems(paths: string[]): Promise<DesktopBoxItem[]> {
  const items: DesktopBoxItem[] = []
  for (const path of paths) {
    const exists = existsSync(path)
    items.push({
      path,
      name: basename(path),
      exists,
      icon: exists ? await fileIconDataUrl(path) : null
    })
  }
  return items
}
