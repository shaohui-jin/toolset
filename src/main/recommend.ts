import { existsSync, lstatSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  Suggestion,
  SuggestionCategory,
  SuggestionRisk,
  SuggestionScan
} from '../shared/contract'

/**
 * 推荐清理。
 *
 * 和按目录浏览完全不同：这里不靠用户自己找，而是用一张规则表点名
 * 「哪些位置是确定安全可删的」。用户通常不知道 npm 缓存有 10GB、
 * 旧版 WebStorm 还占着 4.5GB。
 *
 * 三条硬约束：
 *   1. 路径先读环境变量再回退默认值 —— 用户改过 CARGO_HOME 的话，
 *      死认默认路径会扫不到，甚至删错。
 *   2. 只删缓存，绝不碰配置。浏览器只碰 Cache 系列，JetBrains 只碰
 *      LOCALAPPDATA 下的索引，APPDATA 里的设置与激活信息一律不动。
 *   3. 不递归跟随 junction —— 跟进去会把别处数据算两遍，也可能绕成环。
 */

/** 小于这个体积不展示，避免清单全是几百 KB 的噪音。 */
const MIN_SIZE = 100 * 1024 * 1024

type Category = SuggestionCategory
type Risk = SuggestionRisk

interface Rule {
  id: string
  name: string
  category: Category
  risk: Risk
  /** 候选路径，按顺序取第一个存在的。可能是异步的（旧版本检测要读目录）。 */
  paths: () => string[] | Promise<string[]>
  impact: string
  /** false 表示只提示，不由本工具删。 */
  deletable?: boolean
}

/* ---------- 路径工具 ---------- */

function env(name: string): string | undefined {
  return process.env[name] || undefined
}

function localAppData(): string {
  return env('LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local')
}

function roamingAppData(): string {
  return env('APPDATA') ?? join(homedir(), 'AppData', 'Roaming')
}

function home(): string {
  return homedir()
}

/**
 * 递归算体积。不跟随符号链接/junction：跟进去会把目标盘数据算两遍，
 * 也可能因为兼容别名绕成环。
 */
async function measure(target: string): Promise<{ size: number; files: number }> {
  const info = await stat(target).catch(() => null)
  if (!info) return { size: 0, files: 0 }
  if (info.isFile()) return { size: info.size, files: 1 }

  let size = 0
  let files = 0
  const visit = async (current: string, depth: number): Promise<void> => {
    if (depth > 32) return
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

/* ---------- 旧版本检测 ---------- */

/** 从 `WebStorm2025.1` 这样的名字里取出 `2025.1`。 */
function versionOf(name: string): number[] | null {
  const match = name.match(/(\d{4})\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2])]
}

function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0
    if (left !== right) return left - right
  }
  return 0
}

/**
 * 找出多版本并存时的旧版本目录。
 *
 * 只在同一产品确实有多个版本时才返回 —— 用户只装了一个版本时，
 * 那个版本即使「旧」也不能动，它正在用。
 */
async function staleVersions(root: string, productPrefix: string): Promise<string[]> {
  if (!existsSync(root)) return []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }

  const groups = new Map<string, { name: string; version: number[] }[]>()
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!entry.name.toLowerCase().startsWith(productPrefix.toLowerCase())) continue
    const version = versionOf(entry.name)
    if (!version) continue
    // 产品名 = 去掉尾部版本号
    const product = entry.name.replace(/[\d.]+$/, '')
    const list = groups.get(product) ?? []
    list.push({ name: entry.name, version })
    groups.set(product, list)
  }

  const stale: string[] = []
  for (const list of groups.values()) {
    if (list.length < 2) continue
    list.sort((a, b) => compareVersion(b.version, a.version))
    // 第一个是最新版，保留；其余都是旧版本残留
    for (const item of list.slice(1)) stale.push(join(root, item.name))
  }
  return stale
}

/* ---------- 浏览器缓存子目录 ---------- */

/** 浏览器 profile 下这些子目录才是纯缓存。User Data 里的其他东西一律不碰。 */
const BROWSER_CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'CachedData', 'GPUCache']

/**
 * 列出浏览器所有 profile 的缓存目录。
 *
 * 只取 `User Data\<Profile>\Cache` 这一层，绝不删 `User Data` 本身 ——
 * 书签、密码、Cookie、登录态都在那里。
 */
async function browserCaches(userDataRoot: string): Promise<string[]> {
  if (!existsSync(userDataRoot)) return []
  let entries
  try {
    entries = await readdir(userDataRoot, { withFileTypes: true })
  } catch {
    return []
  }

  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    // 只看 profile 目录（Default、Profile 1 等），跳过 Crashpad 之类
    const isProfile = entry.name.toLowerCase() === 'default' || /^profile\s*\d+$/i.test(entry.name)
    if (!isProfile) continue
    for (const cacheName of BROWSER_CACHE_DIRS) {
      const full = join(userDataRoot, entry.name, cacheName)
      if (existsSync(full)) found.push(full)
    }
    // Network 目录里也有缓存
    const network = join(userDataRoot, entry.name, 'Service Worker', 'CacheStorage')
    if (existsSync(network)) found.push(network)
  }
  return found
}

/* ---------- 规则表 ---------- */

function rules(): Rule[] {
  const local = localAppData()
  const roaming = roamingAppData()
  const homeDir = home()

  return [
    /* --- 包管理器与依赖缓存 --- */
    {
      id: 'npm-cache',
      name: 'npm 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [env('NPM_CONFIG_CACHE') ?? join(local, 'npm-cache')],
      impact: '下次 npm install 会重新下载，已装好的项目不受影响'
    },
    {
      id: 'pnpm-cache',
      name: 'pnpm 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(local, 'pnpm-cache')],
      impact: '下次 pnpm install 会重新下载'
    },
    {
      id: 'pnpm-store',
      name: 'pnpm 全局仓库',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(local, 'pnpm')],
      impact: '下次装包会重新下载。项目里已链接的包不受影响'
    },
    {
      id: 'yarn-cache',
      name: 'Yarn 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [env('YARN_CACHE_FOLDER') ?? join(local, 'Yarn', 'Cache')],
      impact: '下次 yarn install 会重新下载'
    },
    {
      id: 'bun-cache',
      name: 'Bun 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(env('BUN_INSTALL') ?? join(homeDir, '.bun'), 'install', 'cache')],
      impact: '下次 bun install 会重新下载'
    },
    {
      id: 'deno-cache',
      name: 'Deno 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [env('DENO_DIR') ?? join(local, 'deno')],
      impact: '下次运行会重新下载依赖'
    },
    {
      id: 'go-mod',
      name: 'Go 模块缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => {
        const gomod = env('GOMODCACHE')
        if (gomod) return [gomod]
        const gopath = env('GOPATH')
        const root = gopath ? gopath.split(';')[0]! : join(homeDir, 'go')
        return [join(root, 'pkg', 'mod')]
      },
      impact: '下次 go mod download 会重新拉取，项目里已 vendor 的不受影响'
    },
    {
      id: 'cargo-registry',
      name: 'Rust 依赖缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => {
        const cargoHome = env('CARGO_HOME') ?? join(homeDir, '.cargo')
        return [join(cargoHome, 'registry'), join(cargoHome, 'git')]
      },
      impact: '下次 cargo build 会重新下载 crate'
    },
    {
      id: 'maven-repo',
      name: 'Maven 本地仓库',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(homeDir, '.m2', 'repository')],
      impact: '下次 mvn 构建会重新下载依赖，离线构建会失败直到重新拉取'
    },
    {
      id: 'gradle-caches',
      name: 'Gradle 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(env('GRADLE_USER_HOME') ?? join(homeDir, '.gradle'), 'caches')],
      impact: '下次 Gradle 构建会重新下载依赖与插件'
    },
    {
      id: 'nuget-packages',
      name: 'NuGet 包缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [env('NUGET_PACKAGES') ?? join(homeDir, '.nuget', 'packages')],
      impact: '下次 dotnet restore 会重新下载包'
    },
    {
      id: 'pip-cache',
      name: 'pip 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [env('PIP_CACHE_DIR') ?? join(local, 'pip', 'Cache')],
      impact: '下次 pip install 会重新下载 wheel'
    },
    {
      id: 'composer-cache',
      name: 'Composer 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(local, 'Composer', 'cache')],
      impact: '下次 composer install 会重新下载依赖'
    },
    {
      id: 'gem-cache',
      name: 'Ruby gem 缓存',
      category: '包管理',
      risk: 'safe',
      paths: () => [join(homeDir, '.gem'), join(homeDir, '.bundle', 'cache')],
      impact: '下次 bundle install 会重新下载 gem'
    },

    /* --- 构建缓存 --- */
    {
      id: 'go-build',
      name: 'Go 构建缓存',
      category: '构建缓存',
      risk: 'safe',
      paths: () => [env('GOCACHE') ?? join(local, 'go-build')],
      impact: '下次 go build 首次会慢一些'
    },
    {
      id: 'electron-cache',
      name: 'Electron 下载缓存',
      category: '构建缓存',
      risk: 'safe',
      paths: () => [env('ELECTRON_CACHE') ?? join(local, 'electron')],
      impact: '下次打包会重新下载 Electron 二进制'
    },
    {
      id: 'electron-builder-cache',
      name: 'electron-builder 缓存',
      category: '构建缓存',
      risk: 'safe',
      paths: () => [env('ELECTRON_BUILDER_CACHE') ?? join(local, 'electron-builder')],
      impact: '下次打包会重新下载构建工具'
    },

    /* --- IDE --- */
    {
      id: 'jetbrains-old',
      name: 'JetBrains 旧版本',
      category: '旧版本',
      risk: 'careful',
      paths: () => staleVersions(join(local, 'JetBrains'), ''),
      impact: '同一产品已有更新的版本，旧版本的索引与缓存不再需要。配置与激活信息在别处，不受影响'
    },
    {
      id: 'vscode-cache',
      name: 'VSCode 缓存',
      category: 'IDE',
      risk: 'careful',
      paths: () => {
        const base = join(roaming, 'Code')
        return [
          join(base, 'Cache'),
          join(base, 'Code Cache'),
          join(base, 'GPUCache'),
          join(base, 'CachedData')
        ]
      },
      impact: '只删缓存，设置与插件不受影响'
    },
    {
      id: 'cursor-cache',
      name: 'Cursor 缓存',
      category: 'IDE',
      risk: 'careful',
      paths: () => {
        const base = join(roaming, 'Cursor')
        return [
          join(base, 'Cache'),
          join(base, 'Code Cache'),
          join(base, 'GPUCache'),
          join(base, 'CachedData')
        ]
      },
      impact: '只删缓存，设置与扩展不受影响'
    },

    /* --- 浏览器 --- */
    {
      id: 'chrome-cache',
      name: 'Chrome 缓存',
      category: '浏览器',
      risk: 'careful',
      paths: () => browserCaches(join(local, 'Google', 'Chrome', 'User Data')),
      impact: '只删页面缓存，书签、密码、登录态都在 User Data 里，不受影响'
    },
    {
      id: 'edge-cache',
      name: 'Edge 缓存',
      category: '浏览器',
      risk: 'careful',
      paths: () => browserCaches(join(local, 'Microsoft', 'Edge', 'User Data')),
      impact: '只删页面缓存，书签、密码、登录态不受影响'
    },

    /* --- 临时 --- */
    {
      id: 'temp',
      name: '临时文件',
      category: '临时',
      risk: 'careful',
      paths: () => [env('TEMP') ?? join(local, 'Temp')],
      impact: '正在被程序占用的文件会跳过，不影响系统与已装的软件'
    },

    /* --- 回收站 --- */
    {
      id: 'recycle-bin',
      name: '回收站',
      category: '回收站',
      risk: 'careful',
      paths: () => [`${(env('SystemDrive') ?? 'C:').trim()}\\$Recycle.Bin`],
      impact: '清空后不可恢复'
    },

    /* --- 只提示不删 --- */
    {
      id: 'docker-vhdx',
      name: 'Docker 虚拟磁盘',
      category: '构建缓存',
      risk: 'careful',
      deletable: false,
      paths: () => [join(local, 'Docker', 'wsl')],
      impact: '这是整块虚拟磁盘，直接删会丢镜像和容器。请用 docker system prune 清理'
    }
  ]
}

/* ---------- 扫描 ---------- */

export type ProgressSink = (done: number, total: number) => void

/**
 * 跑一遍规则表。
 *
 * 一条规则可能命中多个路径（浏览器多 profile、JetBrains 多旧版本），
 * 合并成一条结果，体积相加 —— 否则清单会被拆成一堆零碎条目。
 */
/**
 * 跑一遍规则表。
 *
 * 一条规则可能命中多个路径（浏览器多 profile、JetBrains 多旧版本），
 * 合并成一条结果，体积相加 —— 否则清单会被拆成一堆零碎条目。
 *
 * 并发跑各规则：串行时要 90 秒以上（npm 缓存 10GB、Chrome 7GB 挨个递归），
 * 用户点进来等不起。并发后小项先出来，界面可以边扫边显示。
 */
const SCAN_CONCURRENCY = 6

export async function scan(
  onProgress?: ProgressSink,
  onItem?: (item: Suggestion) => void
): Promise<SuggestionScan> {
  const list = rules()
  const total = list.length
  const items: Suggestion[] = []
  let done = 0
  let cursor = 0
  onProgress?.(0, total)

  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++
      if (index >= list.length) return
      const rule = list[index]!

      let paths: string[] = []
      try {
        paths = await Promise.resolve(rule.paths())
      } catch {
        paths = []
      }
      paths = paths.filter((path) => path && existsSync(path))

      if (paths.length > 0) {
        let size = 0
        let files = 0
        for (const path of paths) {
          const walked = await measure(path)
          size += walked.size
          files += walked.files
        }

        if (size >= MIN_SIZE) {
          const item: Suggestion = {
            id: rule.id,
            name: rule.name,
            path: paths[0]!,
            category: rule.category,
            risk: rule.risk,
            size,
            files,
            deletable: rule.deletable !== false,
            impact: rule.impact,
            reason: describePaths(paths),
            paths
          }
          items.push(item)
          // 算完一条推一条，界面能立刻显示，不用等全部扫完。
          onItem?.(item)
        }
      }

      done += 1
      onProgress?.(done, total)
    }
  }

  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, list.length) }, () => worker()))

  items.sort((a, b) => b.size - a.size)

  return {
    scanning: false,
    done: total,
    total,
    items,
    scannedAt: Date.now()
  }
}

function describePaths(paths: string[]): string {
  if (paths.length === 1) return paths[0]!
  const names = paths.map((path) => {
    const parts = path.split('\\')
    return parts.slice(-2).join('\\')
  })
  return `${paths.length} 个位置：${names.slice(0, 3).join('、')}${paths.length > 3 ? ' 等' : ''}`
}

/** 供界面判断某个路径是否还在（删除后重扫用）。 */
export function pathExists(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined
  } catch {
    return false
  }
}
