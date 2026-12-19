import { existsSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { RepoCheckItem } from '../shared/contract'

/**
 * 仓库就绪检查。
 *
 * 回答的是「这个仓库现在能不能直接干活」，项目页原来只回答「有没有 node_modules」。
 *
 * 三条约束：
 *   1. 只读。不装依赖、不改 .env、不动 git 状态 —— 这些都是人的决定。
 *   2. 单项目按需跑。41 个项目全查一遍要几十秒，点哪个查哪个。
 *   3. 外部事实由调用方注入（当前 node 版本、包管理器版本），
 *      这样这份逻辑不依赖 nvm.ts / 进程状态，能被普通 node 测试。
 */

/** 调用方提供的外部事实。取不到的一律给 null，检查项据此降级成「跳过」而不是误报。 */
export interface RepoContext {
  /** 当前生效的 node 版本，例如 `24.9.0`。 */
  nodeVersion: string | null
  /** 包管理器可执行文件的实际版本。键是 npm / pnpm / yarn / bun。 */
  managerVersions: Record<string, string | null>
  /** git 未推送的提交数。不是仓库或取不到时为 null。 */
  aheadCount: number | null
  /** git stash 条数。 */
  stashCount: number | null
}

export const EMPTY_CONTEXT: RepoContext = {
  nodeVersion: null,
  managerVersions: {},
  aheadCount: null,
  stashCount: null
}

/**
 * 版本范围判断。
 *
 * 只覆盖项目里真实会写的几种：`>=20`、`^20.11.0`、`20.x`、`20 || 22`、
 * `>=20 <22`（空格表示 AND，和 semver 一致）。
 * 完整 semver 范围解析要几百行，而 engines.node 里九成是这几种写法；
 * 认不出的写法给「无法判断」而不是猜。
 */
export function satisfiesNode(range: string, version: string): boolean | null {
  const wanted = version.trim().replace(/^v/i, '')
  const major = Number(wanted.split('.')[0])
  if (!Number.isInteger(major)) return null

  const text = range.trim()
  if (!text) return null

  // `20 || 22 || >=24` 这种多段，任意一段满足即可。
  const parts = text
    .split('||')
    .map((item) => item.trim())
    .filter(Boolean)
  let known = false
  for (const part of parts) {
    const result = satisfiesAnd(part, major, wanted)
    if (result === null) continue
    known = true
    if (result) return true
  }
  return known ? false : null
}

/**
 * 空格分隔的多个条件表示「同时满足」（semver 的 AND）。
 * `>=20 <22` 就是 20 或 21。任何一段认不出就整段认不出，不半猜。
 */
function satisfiesAnd(part: string, major: number, full: string): boolean | null {
  const tokens = part.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  if (tokens.length === 1) return satisfiesSingle(tokens[0]!, major, full)

  for (const token of tokens) {
    const result = satisfiesSingle(token, major, full)
    if (result === null) return null
    if (!result) return false
  }
  return true
}

function satisfiesSingle(part: string, major: number, full: string): boolean | null {
  // 纯数字或 `20.x` / `20.*`：只比大版本。
  const bare = part.match(/^v?(\d+)(?:\.(?:x|\*))?$/)
  if (bare) return major === Number(bare[1])

  const op = part.match(/^(>=|<=|>|<|=|\^|~)\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
  if (!op) return null

  const [, symbol, rawMajor, rawMinor] = op
  const target = Number(rawMajor)
  switch (symbol) {
    case '>=':
      return major >= target
    case '<=':
      return major <= target
    case '>':
      return major > target
    case '<':
      return major < target
    case '=':
      return major === target
    case '^':
      // ^20.11.0 允许 20.x 里的更高版本，但不跨大版本。
      return major === target && (rawMinor === undefined || compareFull(full, part) >= 0)
    case '~':
      // ~20.11.0 锁次版本。
      return compareFull(full, part) >= 0 && major === target
    default:
      return null
  }
}

/** 按数字逐段比较，`24.9.0` 与 `^20.11.0` 这种。只看大于等于。 */
function compareFull(actual: string, spec: string): number {
  const left = actual.split('.').map((item) => Number(item) || 0)
  const right = (spec.match(/\d+/g) ?? []).map((item) => Number(item))
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = left[i] ?? 0
    const b = right[i] ?? 0
    if (a !== b) return a - b
  }
  return 0
}

/**
 * `.env.example` 与 `.env` 的键差异。
 *
 * 只比键名，不比值：值可能是本地地址、密钥，比对没有意义，
 * 也不该把 .env 的内容读到内存以外的地方。
 */
export function diffEnvKeys(
  example: string,
  actual: string
): { missing: string[]; extra: string[] } {
  const keysOf = (text: string): string[] => {
    const out: string[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      // 兼容 `export KEY=1` 和 `KEY=1` 两种写法。
      const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)
      if (match) out.push(match[1]!)
    }
    return out
  }

  const exampleKeys = keysOf(example)
  const actualKeys = new Set(keysOf(actual))
  const exampleSet = new Set(exampleKeys)

  return {
    missing: exampleKeys.filter((key) => !actualKeys.has(key)),
    extra: [...actualKeys].filter((key) => !exampleSet.has(key))
  }
}

/** 读一个小文本文件，读不到就返回 null。不抛错：缺文件是常态。 */
function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

interface PackageJson {
  name?: unknown
  packageManager?: unknown
  engines?: unknown
}

function readPackage(dir: string): PackageJson | null {
  const text = readText(join(dir, 'package.json'))
  if (text === null) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as PackageJson) : null
  } catch {
    return null
  }
}

/** 从 `pnpm@9.12.0` 这种字段里取出包管理器名与版本。 */
function parsePackageManager(value: unknown): { name: string; version: string } | null {
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^([a-z]+)@(.+)$/i)
  if (!match) return null
  return { name: match[1]!.toLowerCase(), version: match[2]! }
}

const LOCKFILES: { file: string; manager: string }[] = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'bun.lock', manager: 'bun' }
]

/**
 * 跑一遍检查。
 *
 * 每条检查独立 try/catch：读不动某个文件只影响它自己那条，
 * 不能让整页变成「检查失败」。
 */
export async function checkRepo(
  dir: string,
  ctx: RepoContext = EMPTY_CONTEXT
): Promise<RepoCheckItem[]> {
  const items: RepoCheckItem[] = []
  const push = (item: RepoCheckItem): void => {
    items.push(item)
  }

  const pkg = readPackage(dir)

  /* ---- 1. Node 版本 ---- */
  const pin =
    readText(join(dir, '.nvmrc'))?.trim() || readText(join(dir, '.node-version'))?.trim() || null
  const engines = (pkg?.engines ?? {}) as Record<string, unknown>
  const engineRange = typeof engines.node === 'string' ? engines.node : null

  if (!ctx.nodeVersion) {
    push({
      id: 'node',
      level: 'warn',
      title: 'Node 版本',
      detail: '读不到当前 Node 版本，无法判断是否匹配',
      fix: '在「Node 版本」页确认 nvm 已装好并切换过版本'
    })
  } else if (!pin && !engineRange) {
    push({
      id: 'node',
      level: 'warn',
      title: 'Node 版本',
      detail: `当前 ${ctx.nodeVersion}，但项目没声明要求（.nvmrc / engines.node 都没有）`,
      fix: '加一个 .nvmrc 写清版本，换机器时不用猜'
    })
  } else {
    const spec = pin ?? engineRange!
    const source = pin ? '.nvmrc' : 'engines.node'
    // .nvmrc 常写 lts / 具体版本号，能直接比；engines 是范围。
    const ok =
      pin && /^v?\d+(\.\d+)*$/.test(pin)
        ? compareFull(ctx.nodeVersion, pin) === 0 ||
          ctx.nodeVersion.split('.')[0] === pin.replace(/^v/i, '').split('.')[0]
        : satisfiesNode(spec, ctx.nodeVersion)

    if (ok === null) {
      push({
        id: 'node',
        level: 'warn',
        title: 'Node 版本',
        detail: `当前 ${ctx.nodeVersion}，${source} 写的是「${spec}」，这个写法无法自动判断`,
        fix: null
      })
    } else if (ok) {
      push({
        id: 'node',
        level: 'ok',
        title: 'Node 版本',
        detail: `当前 ${ctx.nodeVersion} 满足 ${source}「${spec}」`,
        fix: null
      })
    } else {
      push({
        id: 'node',
        level: 'fail',
        title: 'Node 版本不匹配',
        detail: `当前 ${ctx.nodeVersion}，${source} 要求「${spec}」`,
        fix: `在「Node 版本」页切到符合要求的版本`
      })
    }
  }

  /* ---- 2. 包管理器一致性 ---- */
  const declared = parsePackageManager(pkg?.packageManager)
  const locks = LOCKFILES.filter((item) => existsSync(join(dir, item.file)))

  if (locks.length === 0 && !declared) {
    push({
      id: 'manager',
      level: 'warn',
      title: '包管理器',
      detail: '没有 lockfile，也没写 packageManager 字段',
      fix: '跑一次安装生成 lockfile，团队里版本才一致'
    })
  } else if (locks.length > 1) {
    push({
      id: 'manager',
      level: 'warn',
      title: '包管理器',
      detail: `同时存在 ${locks.map((item) => item.file).join('、')}，不确定该用哪个`,
      fix: '只保留一个 lockfile，其余的删掉并加进 .gitignore'
    })
  } else {
    const lockManager = locks[0]?.manager ?? null
    if (declared && lockManager && declared.name !== lockManager) {
      push({
        id: 'manager',
        level: 'warn',
        title: '包管理器不一致',
        detail: `packageManager 写的是 ${declared.name}，但 lockfile 是 ${lockManager} 的`,
        fix: '统一成一种，改 packageManager 字段或重新生成 lockfile'
      })
    } else {
      const actual = declared?.name ?? lockManager
      const installed = actual ? (ctx.managerVersions[actual] ?? null) : null
      if (declared && installed && installed !== declared.version) {
        push({
          id: 'manager',
          level: 'warn',
          title: '包管理器版本',
          detail: `packageManager 要求 ${declared.name}@${declared.version}，本机是 ${installed}`,
          fix: `用 corepack 或重新安装到 ${declared.version}`
        })
      } else {
        push({
          id: 'manager',
          level: 'ok',
          title: '包管理器',
          detail: actual
            ? `${actual}${installed ? ` ${installed}` : ''}${lockManager ? `，lockfile 是 ${lockManager}` : ''}`
            : '未声明',
          fix: null
        })
      }
    }
  }

  /* ---- 3. 依赖是否过期 ---- */
  const hasModules = existsSync(join(dir, 'node_modules'))
  const lockFile = locks[0]?.file ?? null
  if (!hasModules) {
    push({
      id: 'deps',
      level: 'fail',
      title: '依赖未安装',
      detail: '没有 node_modules，脚本跑不起来',
      fix: declared ? `用 ${declared.name} install 安装依赖` : '安装依赖'
    })
  } else if (lockFile) {
    const lockStat = await stat(join(dir, lockFile)).catch(() => null)
    const modulesStat = await stat(join(dir, 'node_modules')).catch(() => null)
    if (lockStat && modulesStat && lockStat.mtimeMs > modulesStat.mtimeMs + 1000) {
      push({
        id: 'deps',
        level: 'warn',
        title: '依赖可能过期',
        detail: `${lockFile} 比 node_modules 新，装过的版本可能对不上`,
        fix: '重新 install 一次'
      })
    } else {
      push({
        id: 'deps',
        level: 'ok',
        title: '依赖',
        detail: 'node_modules 存在，且不比 lockfile 旧',
        fix: null
      })
    }
  } else {
    push({
      id: 'deps',
      level: 'ok',
      title: '依赖',
      detail: 'node_modules 存在',
      fix: null
    })
  }

  /* ---- 4. 环境变量 ---- */
  const example = readText(join(dir, '.env.example')) ?? readText(join(dir, '.env.sample'))
  if (example === null) {
    push({
      id: 'env',
      level: 'ok',
      title: '环境变量',
      detail: '项目没有 .env.example，跳过',
      fix: null
    })
  } else {
    const actual = readText(join(dir, '.env'))
    if (actual === null) {
      const keys = diffEnvKeys(example, '').missing
      push({
        id: 'env',
        level: 'fail',
        title: '缺少 .env',
        detail: `.env.example 里有 ${keys.length} 个键，但项目里没有 .env`,
        fix: '复制 .env.example 为 .env，再填上真实值'
      })
    } else {
      const { missing, extra } = diffEnvKeys(example, actual)
      if (missing.length > 0) {
        push({
          id: 'env',
          level: 'warn',
          title: '环境变量缺键',
          detail: `.env 里缺 ${missing.length} 个键：${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}`,
          fix: '从 .env.example 补上缺的键'
        })
      } else {
        push({
          id: 'env',
          level: 'ok',
          title: '环境变量',
          detail:
            extra.length > 0
              ? `.env.example 里的键都有；.env 另有 ${extra.length} 个额外键`
              : '.env.example 里的键都有',
          fix: null
        })
      }
    }
  }

  /* ---- 5. git 状态 ---- */
  if (!existsSync(join(dir, '.git'))) {
    push({
      id: 'git',
      level: 'ok',
      title: '版本控制',
      detail: '不是 git 仓库，跳过',
      fix: null
    })
  } else if (ctx.aheadCount === null) {
    push({
      id: 'git',
      level: 'warn',
      title: '版本控制',
      detail: '读不到与远端的差距（没有远端或 git 不可用）',
      fix: null
    })
  } else {
    const parts: string[] = []
    if (ctx.aheadCount > 0) parts.push(`${ctx.aheadCount} 个提交未推送`)
    if ((ctx.stashCount ?? 0) > 0) parts.push(`${ctx.stashCount} 条 stash`)
    if (parts.length === 0) {
      push({
        id: 'git',
        level: 'ok',
        title: '版本控制',
        detail: '与远端一致，没有 stash',
        fix: null
      })
    } else {
      push({
        id: 'git',
        level: 'warn',
        title: '版本控制',
        detail: parts.join('，'),
        fix: ctx.aheadCount > 0 ? 'push 之前先确认改动是否要提交' : 'stash 里的东西容易被忘掉'
      })
    }
  }

  return items
}

/** 只读 git 的差距信息。失败一律 null，不阻塞其他检查。 */
export async function gitGap(
  dir: string,
  run: (args: string[]) => Promise<string | null>
): Promise<{ ahead: number | null; stash: number | null }> {
  const ahead = await run(['rev-list', '--count', '@{u}..HEAD'])
  const stash = await run(['stash', 'list'])
  return {
    ahead: ahead === null ? null : Number(ahead.trim()) || 0,
    stash: stash === null ? null : stash.split(/\r?\n/).filter((line) => line.trim()).length
  }
}
