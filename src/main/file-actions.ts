import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/**
 * 文件动作的参数校验。
 *
 * 渲染进程只传路径字符串，真正落到 shell.openPath / showItemInFolder / clipboard
 * 之前必须在这里确认：路径非空、是绝对路径、打开与定位时文件确实还存在。
 * 单独放一个模块是为了能被普通 node 单测，不依赖 electron。
 */

/** 复制路径用：只要求非空绝对路径，文件已被移走也允许复制。 */
export function assertFilePath(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('文件路径无效')
  }
  const path = input.trim()
  if (!isAbsolute(path)) {
    throw new Error('文件路径无效')
  }
  return path
}

/** 打开与定位用：在 assertFilePath 基础上要求目标存在且是文件。 */
export function assertExistingFile(input: unknown): string {
  const path = assertFilePath(input)
  let info
  try {
    info = statSync(path)
  } catch {
    throw new Error('文件不存在，可能已被移动或删除，可重建索引后再试')
  }
  if (!info.isFile()) {
    throw new Error('目标不是文件')
  }
  return path
}
