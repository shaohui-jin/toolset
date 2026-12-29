import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  PackageManager,
  ProjectInfo,
  ProjectRunResult,
  ProjectScan,
  RunningProjectService
} from '../shared/contract'
import { SKIP_DEPENDENCIES } from './path-rules.ts'
import { portTree } from './ports.ts'
import { collectRunningPorts } from './project-ports.ts'

/**
 * 项目总览：找出机器上的前端项目，把它们的状态摆到一屏里。
 *
 * 和磁盘页的根本区别：磁盘页回答「什么占了空间」，这里回答
 * 「我手头这些仓库现在是什么状态、能不能直接干活」。所以它要读
 * package.json、lockfile、git 状态，还要能真的把脚本跑起来。
 *
 * 三条硬约束：
 *   1. 打开页面不许有副作用。读文件可以，跑脚本必须是人明确点的。
 *      否则一进页面就 npm install 是很恐怖的。
 *   2. 不递归进 node_modules / .git / dist / out。一个仓库的
 *      node_modules 能有十几万文件，跟进去这一页就永远扫不完。
 *   3. 一个项目读坏了不许影响别的。坏 package.json 只标记它自己，
 *      整次扫描照常出结果。
 */

/** 扫描深度上限。多数人是 parent/组/仓库 或者 parent/仓库 这种两层。 */
const MAX_DEPTH = 3

/** 并发扫目录。和 recommend.ts 一样的取舍：大了互相抢磁盘队列。 */
const SCAN_CONCURRENCY = 6

/**
 * 跳过哪些目录在 path-rules.ts 里统一定义。
 * 以前这里自己写一份，和 file-index 那份已经分叉了。
 */
const SKIP_NAMES = SKIP_DEPENDENCIES

/**
 * 判成项目的标志文件。
 *
 * 只认 package.json：pnpm-workspace.yaml / lerna.json 常常是仓库根的
 * 编排配置，本身没有 scripts，列出来点不动，反而添乱。
 */
const MANIFEST = 'package.json'

const execFileAsync = promisify(execFile)

/* ---------- 持久化 ---------- */

export interface ProjectStore {
  read: () => Promise<ProjectScan | null>
  write: (scan: ProjectScan) => Promise<void>
}

let store: ProjectStore | null = null

export function useProjectStore(next: ProjectStore): void {
  store = next
}

/** 没有注入 store 时的兜底，保证测试或早期调用不崩。 */
let memoryScan: ProjectScan | null = null

async function readSaved(): Promise<ProjectScan | null> {
  if (store) {
    try {
      return await store.read()
    } catch {
      return null
    }
  }
  return memoryScan
}

async function save(scan: ProjectScan): Promise<void> {
  memoryScan = scan
  if (store) {
    try {
      await store.write(scan)
    } catch {
      // 存不下不影响这次结果，页面照常显示。
    }
  }
}

/**
 * 只把「哪些项目在清单里」写进磁盘。
 *
 * 不存 items：项目状态（脏文件数、依赖是否已装）随时会变，
 * 存下来下次打开显示的就是过期数据，不如每次现读。
 *
 * scannedAt 由调用方传入：增删项目不该把「上次刷新」时间抹掉。
 */
async function saveProjects(projects: string[], scannedAt: number | null = null): Promise<void> {
  await save({
    projects,
    items: [],
    visitedDirs: 0,
    truncated: false,
    scannedAt
  })
}

/* ---------- 读元信息 ---------- */

interface PackageJson {
  name?: unknown
  scripts?: unknown
  packageManager?: unknown
  engines?: unknown
}

/**
 * 判定包管理器。
 *
 * packageManager 字段是显式声明，优先认它 —— pnpm 项目常见同时有
 * package-lock.json，光看 lockfile 会判错。
 */
function detectPackageManager(dir: string, pkg: PackageJson): PackageManager {
  if (typeof pkg.packageManager === 'string') {
    const name = pkg.packageManager.split('@')[0]?.trim().toLowerCase()
    if (name === 'pnpm' || name === 'yarn' || name === 'npm' || name === 'bun') return name
  }
  if (existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'pnpm-workspace.yaml')))
    return 'pnpm'
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun'
  return 'npm'
}

/** .nvmrc / .node-version 里可能带 v 前缀或注释，这里只取版本主体。 */
function readNodePin(dir: string): string | null {
  for (const name of ['.nvmrc', '.node-version']) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    try {
      const text = readFileSync(file, 'utf8').split(/\r?\n/)[0]?.trim() ?? ''
      if (text && !text.startsWith('#')) return text
    } catch {
      // 读不到就当没有，不值得中断。
    }
  }
  return null
}

/**
 * 读 git 当前分支与脏文件数。
 *
 * 不是 git 仓库、没装 git、或者 git 卡住，一律降级成 null ——
 * 项目页的用途是看状态，不该因为某个目录不是仓库就报错。
 */
async function readGit(dir: string): Promise<{ branch: string | null; dirty: number | null }> {
  // .git 可能是文件（worktree / submodule），所以用 existsSync 而不是判断目录。
  if (!existsSync(join(dir, '.git'))) return { branch: null, dirty: null }
  const run = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: dir,
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8'
      })
      return stdout
    } catch {
      return null
    }
  }
  const branchOut = await run(['rev-parse', '--abbrev-ref', 'HEAD'])
  const branch = branchOut?.trim() || null
  const statusOut = await run(['status', '--porcelain'])
  const dirty =
    statusOut === null ? null : statusOut.split(/\r?\n/).filter((line) => line.trim()).length
  return { branch, dirty }
}

/**
 * 依赖是否已安装。
 *
 * 只做一次 stat 判断目录在不在，不递归算体积 ——
 * 单个 node_modules 递归要 20-30 秒，41 个项目就是十几分钟，
 * 打开页面会一直卡着。体积本来也不是这个页面要回答的问题。
 */
async function hasDependencies(dir: string): Promise<boolean> {
  const info = await stat(join(dir, 'node_modules')).catch(() => null)
  return Boolean(info?.isDirectory())
}

/** 读一个目录的项目概况。任何一步失败都收敛进 problem，不往外抛。 */
async function describe(dir: string, depth: number): Promise<ProjectInfo> {
  const base: ProjectInfo = {
    path: dir,
    name: basename(dir),
    depth,
    packageManager: 'npm',
    nodeRange: null,
    nodePin: null,
    branch: null,
    dirtyCount: null,
    scripts: [],
    hasDependencies: false,
    problem: null
  }

  const pkgFile = join(dir, 'package.json')
  let pkg: PackageJson = {}
  if (existsSync(pkgFile)) {
    try {
      const text = readFileSync(pkgFile, 'utf8')
      // package.json 允许 BOM，JSON.parse 不认，先剥掉。
      const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
      if (parsed && typeof parsed === 'object') pkg = parsed as PackageJson
    } catch (error) {
      base.problem = `package.json 读不动：${error instanceof Error ? error.message : '格式错误'}`
    }
  }

  if (typeof pkg.name === 'string' && pkg.name.trim()) base.name = pkg.name.trim()
  base.packageManager = detectPackageManager(dir, pkg)
  base.nodePin = readNodePin(dir)

  const engines = pkg.engines
  if (engines && typeof engines === 'object') {
    const node = (engines as Record<string, unknown>).node
    if (typeof node === 'string' && node.trim()) base.nodeRange = node.trim()
  }

  const scripts = pkg.scripts
  if (scripts && typeof scripts === 'object') {
    base.scripts = Object.keys(scripts as Record<string, unknown>).filter((key) => key.trim())
  }

  const git = await readGit(dir)
  base.branch = git.branch
  base.dirtyCount = git.dirty

  base.hasDependencies = await hasDependencies(dir)
  return base
}

/* ---------- 扫目录 ---------- */

/** 一个目录值不值得进去看。名字黑名单 + 不跟随链接。 */
async function shouldEnter(dir: string): Promise<boolean> {
  if (SKIP_NAMES.has(basename(dir).toLowerCase())) return false
  const info = await stat(dir).catch(() => null)
  return Boolean(info?.isDirectory())
}

export interface ScanOptions {
  onFound?: (item: ProjectInfo) => void
  onProgress?: (visitedDirs: number) => void
}

/**
 * 扫一批根目录，把里面的项目全找出来。
 *
 * 广度优先逐层推进：浅层的项目先出来，用户不用等深处扫完才看到东西。
 * 每找到一个就通过 onFound 推一次，界面边扫边长。
 */
export async function scan(roots: string[], options: ScanOptions = {}): Promise<ProjectScan> {
  const trimmed = [...new Set(roots.map((root) => resolve(root)).filter((root) => root.trim()))]
  const found: ProjectInfo[] = []
  const seen = new Set<string>()
  let visitedDirs = 0
  let truncated = false

  /** 逐层处理：同一层的目录并发，处理完再进下一层。 */
  const processLevel = async (paths: string[], depth: number): Promise<string[]> => {
    if (paths.length === 0) return []
    const next: string[] = []
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor++
        if (index >= paths.length) return
        const dir = paths[index]!
        visitedDirs += 1
        options.onProgress?.(visitedDirs)

        // 命中 package.json 就是项目。命中之后不再往下钻：
        // monorepo 的子包通常也有 package.json，那会让一屏塞满子包。
        const isProject = existsSync(join(dir, MANIFEST))
        if (isProject && !seen.has(dir)) {
          seen.add(dir)
          const item = await describe(dir, depth)
          found.push(item)
          options.onFound?.(item)
          continue
        }

        let entries
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          // isDirectory() 对 symlink 返回 false，正好避开 junction 成环。
          if (!entry.isDirectory()) continue
          if (SKIP_NAMES.has(entry.name.toLowerCase())) continue
          next.push(join(dir, entry.name))
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(SCAN_CONCURRENCY, paths.length) }, () => worker())
    )
    return next
  }

  const existingRoots: string[] = []
  for (const root of trimmed) {
    if (await shouldEnter(root)) existingRoots.push(root)
  }

  let level = existingRoots
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    level = await processLevel(level, depth)
    if (level.length === 0) break
  }
  // 走完深度上限还有没处理的目录，说明确实截断了 —— 让界面提示一下。
  if (level.length > 0) truncated = true

  // 浅的、没问题的排前面：一屏里先看到最该看的。
  found.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.name.localeCompare(b.name)
  })

  return {
    projects: found.map((item) => item.path),
    items: found,
    visitedDirs,
    truncated,
    scannedAt: Date.now()
  }
}

/**
 * 清单里去重的比对键。
 *
 * Windows 路径大小写不敏感，同一个目录被两个父目录发现时
 * 字符串比对会漏判，所以统一小写。
 */
function keyOf(path: string): string {
  return resolve(path).toLowerCase()
}

/** 读清单里每个项目的当前状态。不扫任何目录，也不碰磁盘上别的路径。 */
export async function load(
  options: { onFound?: (item: ProjectInfo) => void } = {}
): Promise<ProjectScan> {
  const saved = await readSaved()
  const paths = saved?.projects ?? []
  if (paths.length === 0) {
    return { projects: [], items: [], visitedDirs: 0, truncated: false, scannedAt: null }
  }

  const items: ProjectInfo[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++
      if (index >= paths.length) return
      const item = await describe(paths[index]!, 0)
      items.push(item)
      options.onFound?.(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, paths.length) }, () => worker()))

  items.sort((a, b) => a.name.localeCompare(b.name))
  return {
    projects: paths,
    items,
    visitedDirs: 0,
    truncated: false,
    scannedAt: saved?.scannedAt ?? null
  }
}

/**
 * 选一个父目录，把它下面的项目追加进清单。
 *
 * 追加而不是替换：之前的项目要留住。已在清单里的跳过，
 * 所以同一个目录加两次不会出现重复项。
 */
export async function addRoot(root: string, options: ScanOptions = {}): Promise<ProjectScan> {
  const discovered = await scan([root], options)
  const saved = await readSaved()
  const existing = saved?.projects ?? []

  const seen = new Set(existing.map(keyOf))
  const merged = [...existing]
  for (const path of discovered.projects) {
    const key = keyOf(path)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(path)
  }

  await saveProjects(merged)

  // 用合并后的清单重新读一遍状态：新加的、原有的都拿到最新数据。
  const fresh = await load({ onFound: options.onFound })
  return { ...fresh, visitedDirs: discovered.visitedDirs, truncated: discovered.truncated }
}

/** 只刷新清单里各项目的状态，不重新发现任何目录。 */
export async function refresh(options: ScanOptions = {}): Promise<ProjectScan> {
  const fresh = await load({ onFound: options.onFound })
  const saved = await readSaved()
  if (saved) await save({ ...saved, projects: fresh.projects, items: [], scannedAt: Date.now() })
  return { ...fresh, scannedAt: Date.now() }
}

/**
 * 从清单移除一个项目。只动清单，磁盘上的文件一个都不碰。
 *
 * 刻意不调 load()：那会把剩下每个项目的 package.json、git 状态、
 * node_modules 全部重读一遍，35 个项目要一两秒。移除只是摘掉一条，
 * 剩余项目的状态本来就已在界面上，由调用方在内存里过滤即可。
 */
export async function removeProject(path: string): Promise<ProjectScan> {
  const saved = await readSaved()
  const target = keyOf(path)
  const remains = (saved?.projects ?? []).filter((item) => keyOf(item) !== target)
  await saveProjects(remains, saved?.scannedAt ?? null)
  return {
    projects: remains,
    items: [],
    visitedDirs: 0,
    truncated: false,
    scannedAt: saved?.scannedAt ?? null
  }
}

/* ---------- 跑脚本 ---------- */

interface Running {
  child: ChildProcess
  stopped: boolean
  script: string
}

/** 同时在跑的项目 -> 进程。一个项目同时只允许一个脚本。 */
const running = new Map<string, Running>()

export function isRunning(dir: string): boolean {
  return running.has(resolve(dir))
}

/** 正在运行的脚本（供项目页展示端口与进程树）。 */
export function runningProjects(): { path: string; script: string; rootPid: number | null }[] {
  const out: { path: string; script: string; rootPid: number | null }[] = []
  for (const [path, entry] of running) {
    out.push({ path, script: entry.script, rootPid: entry.child.pid ?? null })
  }
  return out
}

/**
 * 运行中的项目脚本各自监听了哪些端口。
 *
 * 复用端口页的进程树：脚本根进程（cmd）→ node / java / ... → 真正监听端口的子进程，
 * 从根进程往下走收集端口；树里找不到根进程时按命令行路径归属兜底。
 */
export async function runningServices(): Promise<RunningProjectService[]> {
  const roots = runningProjects()
  if (roots.length === 0) return []
  const paths = await projectPaths()
  const tree = await portTree(paths)
  return collectRunningPorts(roots, tree)
}

/**
 * 清单里的项目路径。
 *
 * 端口页要用它判断「这个进程属于哪个仓库」：命令行里的路径落在某个项目目录下，
 * 就把那一栏标上项目名。只读清单，不重新扫盘。
 */
export async function projectPaths(): Promise<string[]> {
  const saved = await readSaved()
  return saved?.projects ?? []
}

/**
 * 跑 package.json 里的脚本。
 *
 * 脚本名必须能在磁盘上的 package.json 里找到 —— 渲染进程传什么就执行什么
 * 等于把任意命令执行权交给页面，和 ports.ts 里 assertPid 是同一套防御思路。
 *
 * 包管理器用 run 子命令形式：`pnpm run x` / `npm run x`，yarn 也支持 run。
 */
export async function runScript(
  dir: string,
  script: string,
  onLine?: (line: string) => void
): Promise<ProjectRunResult> {
  const target = resolve(dir)
  if (running.has(target)) throw new Error('这个项目已经有脚本在跑了，先停下再试')

  const pkgFile = join(target, 'package.json')
  if (!existsSync(pkgFile)) throw new Error('这个目录没有 package.json')

  let pkg: PackageJson = {}
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8').replace(/^\uFEFF/, '')) as PackageJson
  } catch (error) {
    throw new Error(`package.json 读不动：${error instanceof Error ? error.message : '格式错误'}`)
  }

  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>
  if (typeof script !== 'string' || !Object.prototype.hasOwnProperty.call(scripts, script)) {
    throw new Error(`package.json 里没有名为 ${script || '(空)'} 的脚本`)
  }

  const manager = detectPackageManager(target, pkg)
  // Windows 上 npm/pnpm/yarn 是 .cmd，必须 shell 才能找到，否则 ENOENT。
  const command = `${manager} run ${script}`

  return new Promise<ProjectRunResult>((resolvePromise, reject) => {
    const child = spawn(command, {
      cwd: target,
      windowsHide: true,
      shell: true,
      env: { ...process.env, FORCE_COLOR: '0' }
    })

    const entry: Running = { child, stopped: false, script }
    running.set(target, entry)

    let output = ''
    let pending = ''

    const consume = (chunk: string): void => {
      output += chunk
      if (!onLine) return
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) onLine(line.trimEnd())
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', consume)
    child.stderr?.on('data', consume)

    /**
     * 只清自己那一份。
     *
     * 停掉一个脚本后立刻重跑时，新进程已经写进 map 了，
     * 旧进程的 close 事件这时才到 —— 无脑 delete 会把新进程的记录抹掉，
     * 之后就停不掉它了。
     */
    const release = (): void => {
      if (running.get(target) === entry) running.delete(target)
    }

    child.on('error', (error) => {
      release()
      reject(new Error(`无法启动 ${manager}：${error.message}`))
    })

    child.on('close', (code) => {
      release()
      if (onLine && pending.trim()) onLine(pending.trimEnd())
      resolvePromise({
        code: entry.stopped ? null : (code ?? -1),
        stopped: entry.stopped,
        output
      })
    })
  })
}

/**
 * 结束正在跑的脚本。
 *
 * Windows 上 npm run 会再拉一层 cmd/node，只杀直接子进程会留下孤儿占着端口。
 * 用 taskkill /T 连整棵进程树一起收。
 */
export async function stopScript(dir: string): Promise<void> {
  const target = resolve(dir)
  const entry = running.get(target)
  if (!entry) return
  entry.stopped = true
  const pid = entry.child.pid
  if (!pid) {
    if (running.get(target) === entry) running.delete(target)
    return
  }
  try {
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      windowsHide: true,
      timeout: 5000
    })
  } catch {
    // 进程可能已经自己退出了，这里不算失败。
  }
  if (running.get(target) === entry) running.delete(target)
}
