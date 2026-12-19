/**
 * 目录跳过规则。
 *
 * 项目扫描、文件索引、磁盘浏览三处都要判断「这个目录该不该进去」，
 * 但各自需要的强度不同。以前三份名单各写一份，已经分叉了：
 * file-index 跳过 windows / winsxs，projects 不跳。
 *
 * 现在按用途分成两组，调用方按模式取：
 *   - project  扫项目：跳过依赖与产物。不会遇到 windows，所以不需要系统目录。
 *   - index    建文件索引：额外跳过系统目录，那些地方用户从来不搜。
 *
 * 磁盘浏览**不用这个**：它的用途就是看 node_modules 有多大，
 * 跳过就失去意义了。它只在删除防护里用系统目录名单。
 *
 * 纯常量与纯函数，不碰文件系统，可被普通 node 测试。
 */

/** 依赖、版本库内部、构建产物。扫项目与建索引都不该进去。 */
export const SKIP_DEPENDENCIES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'out',
  'release',
  '.next',
  '.nuxt',
  '.output',
  'coverage',
  '.cache',
  '.turbo',
  '$recycle.bin',
  'system volume information'
])

/**
 * 系统目录。只有建文件索引时跳过 —— 它们占全盘文件数的一大半，
 * 而用户从来不会去搜 C:\Windows 里的东西。
 *
 * 扫项目时不跳：项目根本不会放在这些地方，加了也只是多一次比较。
 */
export const SKIP_SYSTEM: ReadonlySet<string> = new Set([
  'windows',
  'winsxs',
  'installer',
  'temp',
  'assembly',
  'driverstore',
  'servicing'
])

export type SkipMode = 'project' | 'index'

/** 判断一个目录名是否该跳过。名字一律小写传入。 */
export function shouldSkipDir(name: string, mode: SkipMode): boolean {
  const lower = name.toLowerCase()
  if (SKIP_DEPENDENCIES.has(lower)) return true
  if (mode === 'index' && SKIP_SYSTEM.has(lower)) return true
  return false
}

/**
 * 点开头的目录是否跳过。
 *
 * 建索引时跳（多半是工具缓存），扫项目时不跳 ——
 * 有些团队真的把项目放在 `.projects` 这类目录下。
 */
export function shouldSkipHidden(mode: SkipMode): boolean {
  return mode === 'index'
}
