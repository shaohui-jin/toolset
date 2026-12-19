import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statfsSync,
  writeFileSync
} from 'node:fs'
import { cp, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, parse, resolve, sep } from 'node:path'
import type {
  DiskDeleteResult,
  DiskListing,
  DiskNode,
  DiskNodeSize,
  DiskNodeState,
  DiskVolumeInfo,
  FileHolder,
  MigrateLogEntry,
  MigratePlan,
  MigrateResult,
  MigrateStrategy
} from '../shared/contract'

/**
 * 磁盘扫描、删除与迁移。
 *
 * 这个模块会真的删文件、搬目录，所以边界必须先画清：
 *   1. 系统目录与盘符根一律禁止操作
 *   2. 删除只接受用户在当前扫描结果里明确勾选的路径
 *   3. 迁移必须先复制并校验，再动原目录；任何一步失败都要能回滚
 *
 * 迁移分两种策略，选择原则是「能改配置就别动文件系统」：
 *   - config：目标有官方配置项（npm 缓存、pnpm 仓库、Electron 下载缓存），
 *     改配置即可，不建链接、不留 junction
 *   - junction：没有配置项的应用数据目录，只能搬走 + 在原位建 junction，
 *     这样程序按原路径仍能访问。junction 本身只占约 4KB。
 *
 * 同卷迁移一律拒绝：数据只是从 A 目录挪到 B 目录，不省任何空间，纯白搬。
 */

/** 进度回调带上路径，界面才能把转圈精确到某一行，而不是整页共用一条进度。 */
export type DiskProgress = (path: string, done: number, total: number) => void

/** 文件数超过这个量就按顶层子项分片删，避免一次删除卡住主进程。 */
const CHUNK_THRESHOLD = 2000

/* ---------- 保护名单 ---------- */

/**
 * 绝对不允许动的目录名（不区分大小写）。
 *
 * 判据是「删了系统或环境会不会坏」：
 *   - 系统本身：Windows、Program Files、ProgramData、boot、EFI、WinSxS 等
 *   - 系统恢复与引导：$Recycle.Bin 之外的恢复分区、System Volume Information
 *   - 驱动与系统缓存：DriverStore、Windows\Temp 之外的系统组件
 * 用户自己的应用数据不在此列 —— 那些是可以删/迁的，只是删了应用要重新配。
 */
const PROTECTED_NAMES = new Set([
  'windows',
  'users', // C:\Users 本身：删掉等于毁掉所有用户的配置
  'program files',
  'program files (x86)',
  'programdata',
  '$recycle.bin',
  'system volume information',
  'recovery',
  'perflogs',
  'config.msi',
  '$windows.~bt',
  '$windows.~ws',
  'boot',
  'efi',
  'winsxs',
  'drivers',
  'driverstore'
])

/** 这些名字只有在特定父目录下才是禁区。 */
const PROTECTED_UNDER = new Map<string, Set<string>>([
  // C:\Windows\Temp、C:\Windows\System32 之类
  ['windows', new Set(['temp', 'system32', 'syswow64', 'fonts', 'assembly', 'servicing'])],
  // ProgramData\Microsoft 里有系统组件
  ['programdata', new Set(['microsoft', 'package cache'])]
])

/** 用户目录下同样不该动的（只有它本身，不含子目录）。 */
const PROTECTED_USER_DIRS = new Set(['appdata'])

/**
 * Windows 的历史兼容 junction。
 *
 * 这些是 XP 时代留下的向后兼容别名，指向自己或邻近目录（例如
 * `AppData\Local\Application Data` 指回 `AppData\Local` 本身）。
 * 它们既不能被清理（删了会破坏老程序兼容），跟进去还会无限递归。
 *
 * 按名字判断，并且必须同时是链接 —— 用户自己建的同名真实目录不受影响。
 * 中文系统的名字会被本地化，所以中英文都要列上；实测本机用户目录下
 * 10 个这种链接里有 6 个是中文名，只匹配英文会漏掉大半。
 *
 * 不按「位置」一刀切：那会把用户迁移后形成的 junction（比如
 * AppData\Roaming\LarkShell 指向别的盘）也一起藏掉，那些是正常数据入口。
 */
const LEGACY_JUNCTIONS = new Set([
  // 英文系统
  'application data',
  'local settings',
  'temporary internet files',
  'my documents',
  'my music',
  'my pictures',
  'my videos',
  'cookies',
  'nethood',
  'printhood',
  'recent',
  'sendto',
  'start menu',
  'templates',
  'documents and settings',
  // 中文系统（名字被本地化）
  '「开始」菜单',
  '开始菜单',
  '我的文档',
  '我的音乐',
  '我的图片',
  '我的视频',
  '我最近使用的文档',
  '收藏夹',
  '网上邻居',
  '打印后台处理程序',
  '模板'
])

/** 是不是历史兼容 junction（名字命中且确实是链接）。 */
function isLegacyJunction(name: string, isLink: boolean): boolean {
  if (!isLink) return false
  return LEGACY_JUNCTIONS.has(name.toLowerCase())
}

/**
 * 把路径规范化成 Win32 真正会去访问的那个路径。
 *
 * 这一步是安全检查的前提，不能省。实测确认过这几种写法会绕过朴素的名字比较：
 *   C:\Windows.      Win32 会去掉每段末尾的点和空格 → 指向 C:\Windows
 *   C:\Windows   ┘   同上（尾空格）
 *   C:\PROGRA~1      8.3 短名，实际是 C:\Program Files
 * 还有 junction / symlink 会指向保护区。
 *
 * 处理顺序：先按段去掉尾点尾空格，再用 realpath 展开短名与链接。
 * realpath 对不存在的路径会抛错，那种情况退回上一步的结果（删不了东西，但检查仍要过）。
 */
function canonicalize(target: string): string {
  const full = resolve(target)
  // 每段去掉尾部的点与空格；盘符根单独保留（"C:\" 不能被吃掉反斜杠）。
  const parsed = parse(full)
  const rest = full.slice(parsed.root.length)
  const cleanedRest = rest
    .split(sep)
    .map((segment) => segment.replace(/[. ]+$/, ''))
    .join(sep)
  const trimmed = `${parsed.root}${cleanedRest}`

  try {
    return realpathSync.native(trimmed)
  } catch {
    return trimmed
  }
}

/** 段比较只看名字，统一小写。 */
function lowerName(segment: string | undefined): string {
  return (segment ?? '').toLowerCase()
}

/**
 * 系统目录与盘符根不允许操作。
 *
 * 判据只有一条：删了会不会把系统或开发环境搞坏。
 *   - 盘符根、Windows、Program Files、ProgramData、Users、引导分区 → 禁区
 *   - Windows\Temp、System32、ProgramData\Microsoft 这类系统组件 → 禁区
 *   - 用户目录本身、AppData 本身 → 禁区（但它的子目录可以动）
 *   - AppData\Roaming\某应用、Documents\某目录 → **允许**，这正是要清理的对象
 *
 * 检查前先 canonicalize：`C:\Windows.`、`C:\PROGRA~1` 这些写法必须和被展开后的
 * 真实路径一起比，否则等于留了后门。
 */
export function isProtectedPath(target: string): boolean {
  const full = canonicalize(target)
  const parsed = parse(full)

  // 盘符根（C:\ 与 C: 都算）
  if (full === parsed.root || full === parsed.root.replace(/\\$/, '')) return true

  const segments = full.slice(parsed.root.length).split(sep).filter(Boolean)
  if (segments.length === 0) return true

  const home = canonicalize(homedir())
  const normalizedFull = full.toLowerCase()
  const normalizedHome = home.toLowerCase()
  const isUnderHome =
    normalizedFull === normalizedHome || normalizedFull.startsWith(`${normalizedHome}${sep}`)

  if (isUnderHome) {
    const relative = full.slice(home.length).split(sep).filter(Boolean)
    // 用户根目录本身
    if (relative.length <= 1) return true
    // 只保护 AppData 这一层，允许进到 AppData\Roaming\xxx
    if (relative.length === 2 && PROTECTED_USER_DIRS.has(lowerName(relative[1]))) return true
    return false
  }

  const first = lowerName(segments[0])
  if (PROTECTED_NAMES.has(first)) return true

  // 父目录命中时，检查子项是否也在禁区（例如 C:\Windows\Temp）
  const guarded = PROTECTED_UNDER.get(first)
  if (guarded && segments.length >= 2 && guarded.has(lowerName(segments[1]))) {
    return true
  }

  return false
}
/* ---------- 占用检测 ---------- */

/**
 * 用 Windows Restart Manager 查某个文件/目录正被哪些进程占用。
 *
 * 为什么不靠试删来判断：试删只能得到一个布尔值「删不掉」，
 * 而 RM 能直接给出进程名和 PID，用户可以据此决定要不要先关掉它。
 *
 * 目录会被展开成「目录下所有文件」注册给 RM —— 这是 RM 的用法限制，
 * 它只认文件。文件太多时截断，避免一次注册几万个路径把命令拼爆。
 */
const RM_MAX_FILES = 200

const RM_SCRIPT = `
$ErrorActionPreference='Stop'
$list = $env:RM_PATHS -split "\\n" | Where-Object { $_ }
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class RmCheck {
  [StructLayout(LayoutKind.Sequential)] public struct FT { public uint lo; public uint hi; }
  [StructLayout(LayoutKind.Sequential)] public struct UP { public int pid; public FT start; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct PI {
    public UP Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string app;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string svc;
    public int type; public uint status; public uint session;
    [MarshalAs(UnmanagedType.Bool)] public bool restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
  public static extern int RmStartSession(out uint h, int flags, string key);
  [DllImport("rstrtmgr.dll")]
  public static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
  public static extern int RmRegisterResources(uint h, uint nf, string[] files, uint na, IntPtr apps, uint ns, string[] svcs);
  [DllImport("rstrtmgr.dll")]
  public static extern int RmGetList(uint h, out uint need, ref uint have, [In,Out] PI[] info, ref uint reasons);
}
"@

$h = 0
$key = [Guid]::NewGuid().ToString()
if ([RmCheck]::RmStartSession([ref]$h, 0, $key) -ne 0) { '[]'; exit 0 }
try {
  if ([RmCheck]::RmRegisterResources($h, $list.Count, $list, 0, [IntPtr]::Zero, 0, $null) -ne 0) {
    '[]'; exit 0
  }
  $need = 0; $have = 0; $reasons = 0
  $rc = [RmCheck]::RmGetList($h, [ref]$need, [ref]$have, $null, [ref]$reasons)
  if ($rc -ne 234) { '[]'; exit 0 }
  $arr = New-Object 'RmCheck+PI[]' $need
  $have = $need
  if ([RmCheck]::RmGetList($h, [ref]$need, [ref]$have, $arr, [ref]$reasons) -ne 0) { '[]'; exit 0 }
  $out = @()
  for ($i = 0; $i -lt $have; $i++) {
    $out += [pscustomobject]@{ pid = $arr[$i].Process.pid; name = $arr[$i].app }
  }
  ConvertTo-Json -InputObject @($out) -Compress -Depth 3
} finally {
  [RmCheck]::RmEndSession($h) | Out-Null
}
`.trim()

/** 收集目录下的文件路径，供 RM 注册。只取前若干个，够判断「有没有被占用」了。 */
async function collectFiles(dir: string, acc: string[]): Promise<void> {
  if (acc.length >= RM_MAX_FILES) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (acc.length >= RM_MAX_FILES) return
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) await collectFiles(full, acc)
    else if (entry.isFile()) acc.push(full)
  }
}

/**
 * 进程链路的查询实现由 index.ts 注入。
 *
 * disk.ts 不引 electron、也不该反向依赖 ports.ts（那边要跑 PowerShell），
 * 所以这里留一个注入点。没注入时链路为空，功能照常可用。
 */
export interface ChainLookup {
  /** 查一个 PID 的祖先链与子树规模。取不到时返回 null。 */
  lookup: (pid: number) => Promise<{ chain: string[]; subtree: number } | null>
}

let chainLookup: ChainLookup | null = null

export function useChainLookup(next: ChainLookup): void {
  chainLookup = next
}

export async function holders(target: string): Promise<FileHolder[]> {
  const full = resolve(target)
  const info = await stat(full).catch(() => null)
  if (!info) return []

  const paths: string[] = []
  if (info.isDirectory()) await collectFiles(full, paths)
  else paths.push(full)
  if (paths.length === 0) return []

  let raw = ''
  try {
    raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RM_SCRIPT], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, RM_PATHS: paths.join('\n') },
      timeout: 30_000
    })
  } catch {
    return []
  }

  const text = raw.trim()
  if (!text) return []
  try {
    const parsed = JSON.parse(text) as unknown
    const items = Array.isArray(parsed) ? parsed : [parsed]
    const seen = new Set<number>()
    const result: FileHolder[] = []
    for (const item of items) {
      const value = item as Record<string, unknown>
      const pid = Number(value.pid)
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue
      seen.add(pid)
      result.push({
        pid,
        name: typeof value.name === 'string' ? value.name : '未知进程',
        // 链路由调用方注入的实现补，这里先给空。
        chain: [],
        subtree: 1
      })
    }

    /*
     * 补链路。
     *
     * 查不到不算失败：权限受限或进程刚好退出时拿不到树，
     * 这时退回「只有 PID 和进程名」，和以前一样。
     * 但并发查而不是逐个等：占用者常有五六个，串行会明显变慢。
     */
    if (chainLookup) {
      await Promise.all(
        result.map(async (item) => {
          const found = await chainLookup!.lookup(item.pid).catch(() => null)
          if (!found) return
          item.chain = found.chain
          item.subtree = found.subtree
        })
      )
    }

    return result
  } catch {
    return []
  }
}

/**
 * 只缓存「有哪些盘」。
 *
 * 剩余空间必须每次实时读：删完缓存、装完软件它就变了。
 * 之前把整个数组（含 freeBytes）一起缓存，导致整个进程生命周期内
 * 界面上的可用空间永远是首次进入页面时的旧值。
 *
 * statfsSync 实测单次约 0.05ms，三个盘一轮 0.14ms，完全不值得缓存。
 */
let volumeLetters: string[] | null = null

export function volumes(): DiskVolumeInfo[] {
  if (!volumeLetters) {
    volumeLetters = []
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      // 探测盘符在断开的网络盘上可能卡几秒，所以这层结果要缓存
      if (existsSync(`${letter}:\\`)) volumeLetters.push(letter)
    }
  }

  const result: DiskVolumeInfo[] = []
  for (const letter of volumeLetters) {
    try {
      const stats = statfsSync(`${letter}:\\`)
      const total = stats.blocks * stats.bsize
      if (total === 0) continue
      result.push({
        letter: `${letter}:`,
        label: '',
        totalBytes: total,
        freeBytes: stats.bfree * stats.bsize
      })
    } catch {
      // 光驱、未就绪的移动盘这次跳过，但保留在盘符列表里，插回来还能看到
    }
  }
  return result
}

/** 让下一次 volumes() 重新探测盘符，用于插拔 U 盘或手动刷新。 */
export function invalidateVolumes(): void {
  volumeLetters = null
}

function volumeOf(target: string): string {
  return parse(resolve(target)).root
}

function freeBytesOf(target: string): number {
  try {
    const stats = statfsSync(volumeOf(target))
    return stats.bfree * stats.bsize
  } catch {
    return 0
  }
}

/* ---------- 体积统计 ---------- */

/**
 * 递归算体积。遇到 junction / symlink 不进入 —— 否则会顺着链接跑到另一块盘，
 * 既重复统计也可能绕成环。
 *
 * 对单个文件也有效：之前对文件走 readdir 会抛 ENOTDIR 然后返回 {0,0}，
 * 导致文件迁移的「复制后校验体积」形同虚设（0 === 0 恒成立），删源前等于没验证。
 */
async function walkSize(target: string): Promise<{ size: number; files: number }> {
  const info = await stat(target).catch(() => null)
  if (info?.isFile()) return { size: info.size, files: 1 }

  let size = 0
  let files = 0

  const visit = async (current: string, depth: number): Promise<void> => {
    if (depth > 40) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await visit(full, depth + 1)
      } else if (entry.isFile()) {
        try {
          const fileInfo = await stat(full)
          size += fileInfo.size
          files += 1
        } catch {
          // 扫描期间文件被删掉很常见。
        }
      }
    }
  }

  await visit(target, 0)
  return { size, files }
}

function isJunction(target: string): boolean {
  try {
    const info = lstatSync(target, { throwIfNoEntry: false })
    return Boolean(info?.isSymbolicLink())
  } catch {
    return false
  }
}

/* ---------- 列目录 ---------- */

/**
 * 列出某一层的直接子项及其体积。按需展开，不做整盘递归。
 *
 * 每个子项的 state 决定界面能否勾选：
 *   protected  系统目录，禁止操作
 *   link       已经是 junction，展开会跟随但不重复计数
 *   sameVolume 与当前层同卷，迁移没意义
 */
export async function list(dir: string, options: { showAll?: boolean } = {}): Promise<DiskListing> {
  const full = resolve(dir)
  const info = await stat(full).catch(() => null)
  if (!info || !info.isDirectory()) throw new Error('目录不存在')

  const parsed = parse(full)
  const isRoot = full === parsed.root || full === parsed.root.replace(/\\$/, '')
  const isHome = full.toLowerCase() === homedir().toLowerCase()
  const volume = parsed.root

  let entries
  try {
    entries = await readdir(full, { withFileTypes: true })
  } catch {
    throw new Error('没有权限读取这个目录')
  }

  const nodes: DiskNode[] = []
  for (const entry of entries) {
    // 默认隐藏点开头与系统隐藏项，避免一屏全是噪音。
    if (!options.showAll && entry.name.startsWith('.')) continue

    const path = join(full, entry.name)
    const link = entry.isSymbolicLink()
    const isDir = entry.isDirectory() || link

    if (!isDir && !entry.isFile()) continue

    // Windows 的历史兼容 junction（Application Data 之类）直接不列出：
    // 它们指向自己或邻近目录，删了破坏兼容，跟进去还会无限递归。
    if (isLegacyJunction(entry.name, link)) continue

    /*
     * 体积：先查缓存，命中就直接给数字；没命中留 null，交给后台 measureNodes 填。
     *
     * 这是「返回上一页秒出」的关键 —— 之前缓存只在 measureNodes 里读，
     * 列表本身仍然先渲染成空白再等事件推过来，看起来跟没缓存一样。
     * 目录要递归整棵子树（C:\Windows 几十万文件几十秒），绝不能挡在 list() 里算。
     */
    let size: number | null = null
    let files: number | null = null
    let fromCache = false
    if (!isDir) {
      const fileInfo = await stat(path).catch(() => null)
      size = fileInfo?.size ?? 0
      files = 1
    } else if (link) {
      // 链接不统计体积（跟进去会把目标盘的数据算两遍），直接给 0 而不是 null，
      // 否则它会永远停在「统计中」，进度条永远到不了 100%。
      size = 0
      files = 0
    } else {
      const cached = readCache(path)
      if (cached) {
        size = cached.size
        files = cached.files
        fromCache = true
      }
    }

    const lower = entry.name.toLowerCase()
    let state: DiskNodeState = 'normal'
    let note: string | null = null

    if (link) {
      state = 'link'
      note = '已是指向其他位置的链接'
    } else if (isRoot && PROTECTED_NAMES.has(lower)) {
      state = 'protected'
      note = '系统目录，不允许操作'
    } else if (isHome && PROTECTED_USER_DIRS.has(lower)) {
      state = 'protected'
      note = '系统数据目录，不允许操作'
    }
    /*
     * 这里不判同卷：目标盘要到点「迁移」时才选，
     * 此刻不知道要迁去哪，按当前卷判断会把每一条都标成同卷、直接锁死迁移。
     * 同卷的拦截放在 planMigrate() 里，那时目标已确定。
     */

    nodes.push({
      path,
      name: entry.name,
      kind: isDir ? 'dir' : 'file',
      size,
      files,
      expandable: isDir && !link,
      state,
      note,
      fromCache
    })
  }

  /*
   * 排序：全部有体积（命中缓存）时按体积降序，和统计完成后的顺序一致，
   * 这样返回上一页时顺序不会突然跳变。还有未知体积时先按「目录在前、名称序」，
   * 等后台统计完由界面重排一次。
   */
  const allSized = nodes.every((node) => node.size !== null)
  if (allSized) {
    nodes.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  } else {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }

  let totalBytes = 0
  let freeBytes = 0
  try {
    const stats = statfsSync(volume)
    totalBytes = stats.blocks * stats.bsize
    freeBytes = stats.bfree * stats.bsize
  } catch {
    // 卷信息拿不到不影响列出内容。
  }

  return { root: full, volume, nodes, totalBytes, freeBytes }
}

/* ---------- 体积缓存 ---------- */

/**
 * 目录体积缓存。
 *
 * 递归统计一棵子树很贵（C:\Windows 几十万文件），而它在两次进入之间
 * 几乎不会变。不缓存的话，每次切回上一页都要从头再扫一遍。
 *
 * 失效策略三管齐下：
 *   1. TTL：超过 30 分钟当作过期，避免长期显示陈旧数字
 *   2. 写操作后精确失效：删除、迁移会改动路径，连同其所有祖先一起清掉
 *   3. 手动清空：界面上给「清除缓存重新统计」按钮
 *
 * key 用小写路径：Windows 文件系统大小写不敏感，
 * 同一个目录用 C:\Users 和 c:\users 访问必须命中同一条缓存。
 */
interface SizeCacheEntry {
  size: number
  files: number
  at: number
}

const CACHE_TTL_MS = 30 * 60 * 1000
const sizeCache = new Map<string, SizeCacheEntry>()

function cacheKey(path: string): string {
  return resolve(path).toLowerCase()
}

function readCache(path: string): SizeCacheEntry | null {
  const key = cacheKey(path)
  const hit = sizeCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    sizeCache.delete(key)
    return null
  }
  return hit
}

function writeCache(path: string, size: number, files: number): void {
  sizeCache.set(cacheKey(path), { size, files, at: Date.now() })
}

/**
 * 精确失效：清掉自己与所有祖先。
 *
 * 删了 C:\a\b 之后，C:\a 的体积也变了，只清自己不够。
 * 祖先一路清到盘符根为止。
 */
export function invalidateSizeCache(path: string): void {
  let current = resolve(path)
  while (true) {
    sizeCache.delete(cacheKey(current))
    const parent = parse(current).dir
    if (!parent || parent === current) break
    current = parent
  }
}

export function clearSizeCache(): void {
  sizeCache.clear()
}

export function sizeCacheInfo(): { entries: number } {
  return { entries: sizeCache.size }
}

/* ---------- 后台体积统计 ---------- */

/**
 * 每次列目录递增一次。统计循环每轮都检查它，发现变了就立刻退出 ——
 * 这样切盘或进子目录时，上一次的递归会马上停下，不会继续吃磁盘 IO。
 */
let measureToken = 0

export function cancelMeasure(): void {
  measureToken += 1
}

/**
 * 并发统计节点体积，算一个推一个。
 *
 * 命中缓存的不再递归，直接回调缓存值 —— 这是「返回上一页秒出」的关键。
 *
 * 用并发池而不是串行：串行时一个大目录（比如 41GB/17.8 万文件的用户目录）
 * 会把后面所有项都堵在队列里，进度条长时间停在 1/12，看起来像卡死。
 * 并发后小目录能先算完显示出来，界面始终在动。
 *
 * 并发数控制在 4：再多会互相抢磁盘队列，整体反而更慢。
 */
const MEASURE_CONCURRENCY = 4

export async function measureNodes(
  root: string,
  paths: string[],
  onSize: (item: DiskNodeSize) => void,
  onStart?: (path: string) => void
): Promise<void> {
  const token = ++measureToken
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (true) {
      if (token !== measureToken) return
      const index = cursor++
      if (index >= paths.length) return
      const path = paths[index]!

      const cached = readCache(path)
      if (cached) {
        onSize({ root, path, size: cached.size, files: cached.files, cached: true })
        continue
      }

      // 告诉界面「现在在算这一项」，否则大目录排队时只能干等。
      onStart?.(path)

      const walked = await walkSize(path).catch(() => ({ size: 0, files: 0 }))
      if (token !== measureToken) return
      writeCache(path, walked.size, walked.files)
      onSize({ root, path, size: walked.size, files: walked.files, cached: false })
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(MEASURE_CONCURRENCY, paths.length) }, () => worker())
  )
}

/* ---------- 删除 ---------- */

function assertDeletable(target: string): void {
  const full = resolve(target)
  if (isProtectedPath(full)) {
    throw new Error(`系统目录或盘符根不允许删除：${full}`)
  }
}

/**
 * 删除单个路径。返回结果，不抛错（失败信息放返回值里）。
 *
 * 全程用异步 fs：rmSync 会把 Node 事件循环堵住，界面虽然能点，
 * 但同一时刻别的 IPC（刷新列表、查占用）都会排队等它。
 *
 * 大目录按顶层子项分片删，每片之后让出事件循环并汇报进度，
 * 这样界面能按行显示「这一项删到哪了」，其他操作也不受影响。
 */
export async function removeOne(raw: string, onProgress?: DiskProgress): Promise<DiskDeleteResult> {
  const target = resolve(raw)
  assertDeletable(target)

  if (!existsSync(target)) {
    return { path: target, freed: 0, failedCount: 0, firstError: '路径已不存在' }
  }

  const before = await walkSize(target).catch(() => ({ size: 0, files: 0 }))
  const info = await stat(target).catch(() => null)
  const isDir = Boolean(info?.isDirectory())

  let failedCount = 0
  let firstError: string | null = null
  const recordFailure = (error: unknown): void => {
    failedCount += 1
    if (!firstError) {
      const text = error instanceof Error ? error.message : String(error)
      firstError = text.split(/\r?\n/)[0] ?? text
    }
  }

  // 文件数少时整棵删，省掉逐项遍历的开销。
  if (isDir && before.files > CHUNK_THRESHOLD) {
    const children = await readdir(target).catch(() => [] as string[])
    const total = children.length || 1
    for (let i = 0; i < children.length; i++) {
      const child = join(target, children[i] ?? '')
      try {
        await rm(child, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 })
      } catch (error) {
        recordFailure(error)
      }
      onProgress?.(target, i + 1, total)
      // 每 8 项让出一次事件循环，界面才不会被一串同步 IO 拖住。
      if (i % 8 === 7) await new Promise((done) => setImmediate(done))
    }
    // 收尾删掉空壳目录。用 rmdir 而不是 rm({recursive:false})：
    // 后者对目录抛 EISDIR，被 catch 吞掉后空壳会留下来。
    try {
      await rmdir(target)
    } catch {
      // 目录非空或有占用时保留，不算失败：数据已经删掉了。
    }
  } else {
    try {
      await rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 })
    } catch (error) {
      recordFailure(error)
    }
    onProgress?.(target, 1, 1)
  }

  const result = {
    path: target,
    freed: failedCount === 0 ? before.size : 0,
    failedCount,
    firstError
  }
  // 删掉了（哪怕只删了一部分）就把缓存清掉：体积变了，连同祖先一起失效。
  if (failedCount === 0 || before.size > 0) invalidateSizeCache(target)
  return result
}

/** 批量删除。逐项串行，每项独立回报，一项失败不影响后面的。 */
export async function remove(
  paths: string[],
  onProgress?: DiskProgress
): Promise<DiskDeleteResult[]> {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('没有选中要清理的路径')
  const results: DiskDeleteResult[] = []

  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    results.push(await removeOne(raw, onProgress))
  }

  return results
}

/* ---------- 迁移 ---------- */

/** 有官方配置项的目标。命中时走 config 策略，不建 junction。 */
const CONFIG_TARGETS: { match: RegExp; key: string; describe: string }[] = [
  { match: /[\\/]npm-cache$/i, key: 'cache', describe: 'npm 缓存' },
  { match: /[\\/]\.pnpm-store([\\/]|$)/i, key: 'store-dir', describe: 'pnpm 仓库' },
  {
    match: /[\\/]AppData[\\/]Local[\\/]electron$/i,
    key: 'ELECTRON_CACHE',
    describe: 'Electron 下载缓存'
  },
  {
    match: /[\\/]AppData[\\/]Local[\\/]electron-builder$/i,
    key: 'ELECTRON_BUILDER_CACHE',
    describe: 'electron-builder 缓存'
  }
]

function configHintFor(source: string): { file: string; key: string; value: string } | null {
  for (const target of CONFIG_TARGETS) {
    if (target.match.test(source)) {
      // 全大写键名视为环境变量，其余写 ~/.npmrc。
      const isEnv = target.key === target.key.toUpperCase()
      return {
        file: isEnv ? '用户环境变量' : join(homedir(), '.npmrc'),
        key: target.key,
        value: ''
      }
    }
  }
  return null
}

/**
 * 改写 ini 风格配置里的单个键，其余行逐字保留。
 * 与 registry.ts 的 writeRegistry 同一套规则：只动第一个匹配行，
 * 末尾空串清掉再补一个换行，保证重复写入幂等。
 */
export function writeIniKey(text: string, key: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const pattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`)
  let replaced = false
  const next = lines.map((line) => {
    if (replaced) return line
    if (pattern.test(line)) {
      replaced = true
      return `${key}=${value}`
    }
    return line
  })
  if (!replaced) next.push(`${key}=${value}`)
  while (next.length > 0 && next[next.length - 1] === '') next.pop()
  return `${next.join(eol)}${eol}`
}

/** 写用户级环境变量。不碰系统级，避免需要管理员。 */
function writeUserEnv(key: string, value: string): void {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `[Environment]::SetEnvironmentVariable('${key}','${value.replace(/'/g, "''")}','User')`
    ],
    { windowsHide: true, stdio: 'ignore' }
  )
}

/** 读当前配置值。用于记录改动前的状态，还原时写回。 */
function readConfig(hint: { file: string; key: string }): string | null {
  if (hint.file === '用户环境变量') {
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `[Environment]::GetEnvironmentVariable('${hint.key}','User')`
        ],
        { encoding: 'utf8', windowsHide: true }
      )
      const value = out.trim()
      return value || null
    } catch {
      return null
    }
  }
  if (!existsSync(hint.file)) return null
  try {
    const text = readFileSync(hint.file, 'utf8')
    const pattern = new RegExp(
      `^\\s*${hint.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(.*)$`,
      'm'
    )
    return text.match(pattern)?.[1]?.trim() ?? null
  } catch {
    return null
  }
}

/**
 * 把配置指向新位置。config 策略的核心一步 —— 不做这步，
 * 数据虽然搬走了，但程序还会去旧路径找。
 *
 * 返回改动前的值，供还原时写回。
 */
function applyConfig(
  hint: { file: string; key: string; value: string },
  dest: string
): string | null {
  const previous = readConfig(hint)
  if (hint.file === '用户环境变量') {
    writeUserEnv(hint.key, dest)
    return previous
  }
  const text = existsSync(hint.file) ? readFileSync(hint.file, 'utf8') : ''
  writeFileSync(hint.file, writeIniKey(text, hint.key, dest), 'utf8')
  return previous
}

export async function planMigrate(source: string, destRoot: string): Promise<MigratePlan> {
  const src = resolve(source)
  const dest = resolve(destRoot)
  const blockers: string[] = []
  const warnings: string[] = []

  const srcInfo = await stat(src).catch(() => null)
  if (!srcInfo) blockers.push('源不存在')
  const isFile = Boolean(srcInfo?.isFile())

  if (isProtectedPath(src)) blockers.push('系统目录或盘符根不允许迁移')
  if (!isFile && isJunction(src)) blockers.push('源已经是链接，不需要再迁移')

  const srcVolume = volumeOf(src)
  const destVolume = volumeOf(dest)
  if (srcVolume.toLowerCase() === destVolume.toLowerCase()) {
    blockers.push(`目标和源在同一个卷（${srcVolume}）。同卷迁移只会在盘内换位置，不腾出任何空间。`)
  }

  const destResolved = resolve(dest)
  if (destResolved === src || destResolved.startsWith(src + sep)) {
    blockers.push('目标不能是源自身或源的子目录')
  }

  const walked = isFile
    ? { size: srcInfo?.size ?? 0, files: 1 }
    : await walkSize(src).catch(() => ({ size: 0, files: 0 }))
  const destFree = freeBytesOf(dest)
  if (walked.size > destFree) {
    blockers.push(
      `目标卷剩余空间不足：需要 ${formatSize(walked.size)}，可用 ${formatSize(destFree)}`
    )
  }

  // 文件没有配置项也不需要被按原路径引用，直接移走即可。
  const configHint = isFile ? null : configHintFor(src)
  const strategy: MigrateStrategy = isFile ? 'move' : configHint ? 'config' : 'junction'
  const destPath = join(dest, basename(src))

  if (strategy === 'move') {
    warnings.push('直接移动到目标盘，原位置不留文件。')
    warnings.push('源卷会腾出空间，目标卷相应减少；物理总占用不变。')
  } else if (strategy === 'junction') {
    warnings.push('搬完后会在原位置建一个 junction（约 4KB 的指针），程序按原路径仍能访问。')
    warnings.push('源卷会腾出空间，目标卷相应减少；物理总占用不变。')
  } else {
    warnings.push(`这个目录有官方配置项（${configHint?.key}），改配置即可，不会留下链接。`)
  }
  if (walked.files > 50000) {
    warnings.push(`包含 ${walked.files} 个文件，复制会比较久。`)
  }

  return {
    source: src,
    dest: destPath,
    // 目标根原样带出。界面回传时直接用这个值，不要从 dest 反推：
    // dest 为 D:\xxx 时反推会得到 "D:"，那是盘符相对路径，会落到进程的 per-drive cwd。
    destRoot: dest,
    strategy,
    // 把要写入的值一并给出，界面可以直接展示「将把 cache= 设成什么」。
    configHint: configHint ? { ...configHint, value: destPath } : null,
    blockers,
    warnings,
    bytes: walked.size
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function makeJunction(link: string, target: string): void {
  // mklink 是 cmd 内置命令，必须经 cmd /c 调用。junction 不需要管理员权限。
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', link, target], {
    windowsHide: true,
    stdio: 'ignore'
  })
}

/**
 * 执行迁移。顺序就是安全保证：
 *   1. 复制到目标（不动源）
 *   2. 校验目标体积与源一致
 *   3. 把源改名成临时名（瞬间操作）
 *   4. 建 junction
 *   5. 成功才删临时目录；任何一步失败都改名回滚
 */
export async function migrate(
  source: string,
  destRoot: string,
  onProgress?: DiskProgress
): Promise<MigrateResult> {
  const plan = await planMigrate(source, destRoot)
  if (plan.blockers.length > 0) throw new Error(plan.blockers.join('；'))

  const started = Date.now()
  const src = plan.source
  const dest = plan.dest
  const staging = `${src}.migrating`

  if (existsSync(dest)) throw new Error(`目标已存在同名目录：${dest}`)

  onProgress?.(src, 0, 100)

  // 1. 复制。用 cp 的 recursive，保留时间戳。
  await cp(src, dest, { recursive: true, preserveTimestamps: true, errorOnExist: true })
  onProgress?.(src, 50, 100)

  // 2. 校验体积。复制出错时最容易表现为「少了几个文件」，这里兜住。
  const srcSize = await walkSize(src)
  const destSize = await walkSize(dest)
  if (srcSize.size !== destSize.size || srcSize.files !== destSize.files) {
    await rm(dest, { recursive: true, force: true })
    throw new Error(
      `复制校验失败：源 ${formatSize(srcSize.size)}/${srcSize.files} 个文件，目标 ${formatSize(destSize.size)}/${destSize.files} 个文件`
    )
  }
  onProgress?.(src, 70, 100)

  if (plan.strategy === 'config') {
    // 配置策略：数据已在目标位置，把配置指过去，然后删掉源。
    // 顺序很重要 —— 先写配置再删源，写配置失败时源还在，不会两边都没有。
    if (!plan.configHint) throw new Error('内部错误：config 策略缺少配置位置')
    // 记下改动前的值：还原时必须写回，否则配置会继续指向已被删除的目标目录。
    const previousConfig = applyConfig(plan.configHint, dest)
    await rm(src, { recursive: true, force: true, maxRetries: 2 })
    onProgress?.(src, 100, 100)
    const result: MigrateResult = {
      source: src,
      dest,
      strategy: 'config',
      movedBytes: srcSize.size,
      linked: null,
      durationMs: Date.now() - started,
      previousConfig,
      configHint: plan.configHint,
      leftover: null
    }
    await appendLog(result)
    return result
  }

  if (plan.strategy === 'move') {
    // 文件/目录直接移走，不留链接。目标已复制且校验通过，删源即可。
    await rm(src, { recursive: true, force: true, maxRetries: 2 })
    onProgress?.(src, 100, 100)
    const result: MigrateResult = {
      source: src,
      dest,
      strategy: 'move',
      movedBytes: srcSize.size,
      linked: null,
      durationMs: Date.now() - started,
      previousConfig: null,
      configHint: null,
      leftover: null
    }
    await appendLog(result)
    return result
  }

  // 3. 源改名，为建 junction 腾出路径
  await rename(src, staging)
  onProgress?.(src, 80, 100)

  // 4. 建 junction；失败则把源改回来
  try {
    makeJunction(src, dest)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    // 回滚本身也可能失败（mklink 失败常在 src 留下半成品，rename 会 EPERM）。
    // 那种情况下绝不能对外说「已回滚」—— 必须把真实状态告诉用户。
    try {
      await rename(staging, src)
      throw new Error(`建立 junction 失败，已回滚原目录：${text}`)
    } catch (rollbackError) {
      const rollbackText =
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      if (rollbackText.startsWith('建立 junction 失败，已回滚原目录')) throw rollbackError
      throw new Error(
        `建立 junction 失败，且回滚也失败。数据仍在 ${staging}，目标副本在 ${dest}，请手动处理：${text}；回滚错误：${rollbackText}`
      )
    }
  }
  onProgress?.(src, 95, 100)

  /*
   * 5. 清掉暂存目录。走到这里 junction 已经建好，迁移事实上成功了：
   * 暂存目录删不掉（比如文件被占用）只能算「留了个垃圾目录」，
   * 不能把结果报成失败 —— 否则用户既看不到成功，也拿不到还原入口。
   */
  let leftover: string | null = null
  try {
    await rm(staging, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 })
  } catch {
    leftover = staging
  }
  onProgress?.(src, 100, 100)

  const result: MigrateResult = {
    source: src,
    dest,
    strategy: 'junction',
    movedBytes: srcSize.size,
    linked: true,
    durationMs: Date.now() - started,
    previousConfig: null,
    configHint: null,
    leftover
  }
  await appendLog(result)
  return result
}

/* ---------- 迁移日志与还原 ---------- */

/**
 * 迁移日志落盘。
 *
 * 不能只放内存：关掉应用后「迁移记录」和「还原」入口会一起消失，
 * 已经迁走的目录就再也回不来了。这里用一个可注入的 store，
 * disk.ts 本身不引 electron，主进程启动时把 userData 路径注进来。
 */
export interface MigrateLogStore {
  read: () => Promise<MigrateLogEntry[]>
  write: (entries: MigrateLogEntry[]) => Promise<void>
}

let logStore: MigrateLogStore | null = null
/** 没有注入 store 时的兜底（测试或早期调用），保证不崩。 */
let memoryLogs: MigrateLogEntry[] = []

export function useMigrateLogStore(store: MigrateLogStore): void {
  logStore = store
}

async function readLogs(): Promise<MigrateLogEntry[]> {
  if (!logStore) return [...memoryLogs]
  try {
    return await logStore.read()
  } catch {
    // 日志文件损坏不该挡住迁移本身，当作空列表继续。
    return []
  }
}

async function appendLog(result: MigrateResult): Promise<void> {
  const entry: MigrateLogEntry = { ...result, at: Date.now(), restored: false }
  const list = [entry, ...(await readLogs())].slice(0, 100)
  memoryLogs = list
  if (logStore) await logStore.write(list).catch(() => undefined)
  // 迁移改了源和目标两处，两侧体积都要重算（含各自祖先）。
  invalidateSizeCache(result.source)
  invalidateSizeCache(result.dest)
}

async function markRestored(source: string): Promise<void> {
  const list = await readLogs()
  const next = list.map((item) =>
    item.source === source && !item.restored ? { ...item, restored: true } : item
  )
  memoryLogs = next
  if (logStore) await logStore.write(next).catch(() => undefined)
}

export async function migrateLog(): Promise<MigrateLogEntry[]> {
  return readLogs()
}

/**
 * 还原一次迁移：把数据搬回原位置，并把配置改回去。
 *
 * config 策略必须同时恢复配置 —— 否则数据虽然回到了原位，
 * 配置仍指向即将被删掉的目标目录，npm/Electron 会去一个不存在的地方找缓存。
 */
export async function restore(source: string): Promise<MigrateResult> {
  const list = await readLogs()
  const entry = list.find((item) => item.source === resolve(source) && !item.restored)
  if (!entry) throw new Error('没有找到这次迁移的记录')
  if (!existsSync(entry.dest)) throw new Error('目标位置的数据已经不在了')

  const started = Date.now()
  const src = entry.source
  const staging = `${src}.restoring`

  if (entry.strategy === 'junction') {
    if (isJunction(src)) await rm(src, { recursive: true, force: true })
    else if (existsSync(src)) throw new Error('原位置已经是真实目录，不需要还原')
  }

  await cp(entry.dest, staging, { recursive: true, preserveTimestamps: true })
  // 与 migrate 保持一致：体积与文件数都要对上，只比体积会放过「少几个文件恰好凑平」。
  const back = await walkSize(staging)
  const original = await walkSize(entry.dest)
  if (back.size !== original.size || back.files !== original.files) {
    await rm(staging, { recursive: true, force: true })
    throw new Error(
      `回搬校验失败（${formatSize(back.size)}/${back.files} 个 vs ${formatSize(original.size)}/${original.files} 个），未改动原位置`
    )
  }

  await rename(staging, src)

  // 先恢复配置再删目标目录：顺序反了会出现「配置指向已删目录」的空窗。
  if (entry.strategy === 'config' && entry.configHint) {
    // 原来这个键有值就写回原值；原来没有、是迁移时才加的，就指向源目录
    // （数据已经搬回这里，指回原位最安全）。
    applyConfig(entry.configHint, entry.previousConfig ?? src)
  }

  await rm(entry.dest, { recursive: true, force: true, maxRetries: 2 })
  await markRestored(src)
  // 还原又动了两侧，体积缓存同样要作废。
  invalidateSizeCache(src)
  invalidateSizeCache(entry.dest)

  return {
    source: src,
    dest: entry.dest,
    strategy: entry.strategy,
    movedBytes: back.size,
    linked: null,
    durationMs: Date.now() - started,
    previousConfig: null,
    configHint: null,
    leftover: null
  }
}
