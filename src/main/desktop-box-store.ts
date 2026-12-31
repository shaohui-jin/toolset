import { existsSync, statSync } from 'node:fs'
import { cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { uniqueTargetName } from '../shared/desktop-organize.ts'

/**
 * 收纳盒托管的磁盘操作（不引 electron，node --test 可直接测）。
 *
 * 收纳盒拖入的普通文件/文件夹放在整理目录下按分区名建的子目录里：
 *   - 移入指定目录（同名自动加 ` (2)`，绝不覆盖）；
 *   - 跨盘移动回退「复制 + 删除源」，失败清理半成品；
 *   - 移出盒子时把实物移回原目录（原目录不在则退回桌面）。
 */

function isDirectorySync(dir: string): boolean {
  if (!dir) return false
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/** 在目录里给 name 取一个不与现有条目冲突的文件名（` (2)`、` (3)`…）。 */
export async function uniqueNameInDir(dir: string, name: string): Promise<string> {
  const existing = await readdir(dir).catch(() => [] as string[])
  return uniqueTargetName(name, new Set(existing))
}

/** 移动文件/文件夹到 to：跨盘时回退复制后删除源；失败清理半成品，绝不覆盖目标。 */
export async function movePath(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== 'EXDEV') throw error
  }
  try {
    await cp(from, to, { recursive: true, errorOnExist: true, force: false })
  } catch (copyError) {
    // 目标已存在（规划后被占用）时不能删别人的文件；只有本次新建的半成品才清理
    if ((copyError as NodeJS.ErrnoException | null)?.code !== 'ERR_FS_CP_EEXIST') {
      await rm(to, { recursive: true, force: true }).catch(() => undefined)
    }
    throw copyError
  }
  await rm(from, { recursive: true, force: true })
}

/** 确保目标目录存在且不是同名文件；返回目录路径。 */
export async function ensureDirectory(dir: string): Promise<string> {
  if (!dir) throw new Error('收纳目录未配置')
  const info = await stat(dir).catch(() => null)
  if (info && !info.isDirectory()) throw new Error(`收纳目录被同名文件占用：${dir}`)
  await mkdir(dir, { recursive: true })
  return dir
}

/** 把普通文件/文件夹移进目标目录（同名自动编号），返回新路径。 */
export async function moveIntoDir(sourcePath: string, targetDir: string): Promise<string> {
  await ensureDirectory(targetDir)
  const dest = join(targetDir, await uniqueNameInDir(targetDir, basename(sourcePath) || sourcePath))
  if (existsSync(dest)) throw new Error(`目标目录内同名文件已存在：${dest}`)
  await movePath(sourcePath, dest)
  return dest
}

/** 把托管实物移回原目录（原目录不存在或不是目录时退回 fallbackDir）；返回新路径。 */
export async function moveBackToDir(
  currentPath: string,
  preferredDir: string,
  fallbackDir: string
): Promise<string> {
  const dir = isDirectorySync(preferredDir)
    ? preferredDir
    : isDirectorySync(fallbackDir)
      ? fallbackDir
      : ''
  if (!dir) throw new Error(`原目录不存在：${preferredDir}`)
  const dest = join(dir, await uniqueNameInDir(dir, basename(currentPath) || currentPath))
  await movePath(currentPath, dest)
  return dest
}
