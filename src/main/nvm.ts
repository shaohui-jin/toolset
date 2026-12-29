import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { copyFileSync, existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, delimiter, dirname, join } from 'node:path'
import type {
  InstallableVersion,
  MirrorOption,
  NvmInstalled,
  NvmPackage,
  NvmSnapshot
} from '../shared/contract'

const VERSION = /^\d+\.\d+\.\d+$/
const INSTALL_ALIASES = new Set(['lts', 'latest'])
const USE_ALIASES = new Set(['lts', 'latest', 'newest'])

/** nvm-windows 装在别处时，`where.exe nvm` 会先命中它；这是这台机器上的兜底位置。 */
const FALLBACK_EXE = 'D:\\nvm\\nvm.exe'

/**
 * 可选镜像。latest 由 nvm 的 checkVersionExceedsLatest 决定能否装新版本 ——
 * npmmirror 的 latest 别名长期停在 24.9.0，装 26.x 会被误判「未发布」。
 */
const MIRRORS: { name: string; url: string; npmUrl: string }[] = [
  {
    name: '腾讯云',
    url: 'https://mirrors.cloud.tencent.com/nodejs-release/',
    npmUrl: 'https://mirrors.cloud.tencent.com/npm/'
  },
  {
    name: '清华 TUNA',
    url: 'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/',
    npmUrl: 'https://mirrors.tuna.tsinghua.edu.cn/npm/'
  },
  {
    name: 'nodejs.org 官方',
    url: 'https://nodejs.org/dist/',
    npmUrl: 'https://registry.npmjs.org/'
  },
  {
    name: 'npmmirror（latest 陈旧）',
    url: 'https://npmmirror.com/mirrors/node/',
    npmUrl: 'https://npmmirror.com/mirrors/npm/'
  }
]

export type LineSink = (line: string) => void

export function assertVersion(version: unknown, kind: 'install' | 'use' | 'uninstall'): string {
  if (typeof version !== 'string') {
    throw new Error('版本号无效')
  }
  const value = version.trim()
  if (kind === 'uninstall') {
    if (!VERSION.test(value)) {
      throw new Error('卸载只接受具体版本号，例如 20.19.5')
    }
    return value
  }
  const aliases = kind === 'install' ? INSTALL_ALIASES : USE_ALIASES
  if (!VERSION.test(value) && !aliases.has(value)) {
    throw new Error('版本号无效')
  }
  return value
}

/**
 * 定位 nvm.exe。先问系统（PATH 里的那份），再退回这台机器的安装位置。
 * 都找不到返回 null —— 页面要能说明情况，而不是让整个页面报错。
 */
export function resolveExe(): string | null {
  const fromPath = process.env.PATH ?? ''
  for (const dir of fromPath.split(';')) {
    if (!dir) continue
    const candidate = join(dir.trim(), 'nvm.exe')
    if (existsSync(candidate)) return candidate
  }
  return existsSync(FALLBACK_EXE) ? FALLBACK_EXE : null
}

interface Settings {
  root: string | null
  symlink: string | null
  mirror: string | null
  npmMirror: string | null
}

/**
 * 读 nvm.exe 旁边的 settings.txt。
 *
 * 软链接地址优先读 `path:`，缺失时回退环境变量 NVM_SYMLINK ——
 * nvm 1.2.2 的 saveSettings() 有 bug：它写 `originalpath` 却不写 `path`，
 * 所以只要执行过 `nvm node_mirror`，settings.txt 里的 path 行就会消失。
 * 而 nvm use 用的是环境变量，功能不受影响，只有我们自己读文件时会读到空。
 */
export function readSettings(exePath: string): Settings {
  const file = join(dirname(exePath), 'settings.txt')
  const fromEnv = process.env.NVM_SYMLINK || null
  const empty: Settings = {
    root: null,
    symlink: fromEnv,
    mirror: null,
    npmMirror: null
  }
  if (!existsSync(file)) return empty

  const map = new Map<string, string>()
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_]+)\s*:\s*(.+?)\s*$/)
    if (match) map.set(match[1].toLowerCase(), match[2])
  }
  return {
    root: map.get('root') ?? null,
    symlink: map.get('path') ?? fromEnv,
    mirror: map.get('node_mirror') ?? null,
    npmMirror: map.get('npm_mirror') ?? null
  }
}

interface RunResult {
  code: number
  output: string
}

/**
 * 用固定参数调用 nvm.exe。版本号在调用前已过白名单，这里不拼任何命令行字符串。
 * 逐行回调用于界面上的实时输出；返回值仍是完整输出，便于出错时展示原文。
 */
function runNvm(exePath: string, args: string[], onLine?: LineSink): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, args, {
      windowsHide: true,
      cwd: dirname(exePath),
      env: { ...process.env }
    })

    let output = ''
    let pending = ''
    const consume = (chunk: string): void => {
      output += chunk
      if (!onLine) return
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) onLine(line.trimEnd())
      }
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)
    child.on('error', (error) => reject(new Error(`无法启动 nvm.exe：${error.message}`)))
    child.on('close', (code) => {
      if (onLine && pending.trim()) onLine(pending.trimEnd())
      resolve({ code: code ?? -1, output })
    })
  })
}

/**
 * nvm-windows 失败时不一定改退出码：卸载一个没装的版本也会返回 0。
 * 所以除了退出码，还要认输出里的失败措辞，否则界面会把失败当成功。
 */
const FAILURE =
  /(is not installed|not yet released|error installing|Invalid version|is not available for download|Access is denied|拒绝访问)/i
const USE_SUCCESS = /Now using node/i

function ensureOk(result: RunResult, args: string[]): string {
  const text = result.output.trim()
  if (result.code !== 0) {
    throw new Error(text || `nvm ${args.join(' ')} 退出码 ${result.code}`)
  }
  if (FAILURE.test(text)) {
    throw new Error(text)
  }
  if (args[0] === 'use' && !USE_SUCCESS.test(text)) {
    throw new Error(text || `nvm ${args.join(' ')} 没有报告切换成功`)
  }
  return text
}

/** 解析 `nvm list`。星号那行是当前版本；行尾的 `(Currently using 64-bit executable)` 要剥掉。 */
export function parseList(output: string): NvmInstalled[] {
  const installed: NvmInstalled[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\*)?\s*v?(\d+\.\d+\.\d+)\b/)
    if (!match) continue
    installed.push({ version: match[2], current: Boolean(match[1]) })
  }
  return installed
}

/**
 * 找当前版本。
 *
 * 优先用 `nvm list` 的星号标记，但 nvm-windows 判断当前版本时会看 PATH 里的
 * `node -v`：机器上另有 Node（比如 IDE 自带的运行时）排在软链接前面时，星号会
 * 落在没装过的版本上甚至直接消失，页面就显示「—」。
 * 所以星号缺失时回退到读 nvm 软链接（junction）指向的目录名，这才是 nvm use 真正改的东西。
 */
export function resolveCurrentVersion(
  symlink: string | null,
  installed: NvmInstalled[]
): string | null {
  const marked = installed.find((item) => item.current)?.version
  if (marked) return marked
  if (!symlink) return null
  try {
    const target = readlinkSync(symlink).replace(/^\\\\\?\\/, '')
    const version = basename(target).replace(/^v/i, '')
    if (!VERSION.test(version)) return null
    return installed.some((item) => item.version === version) ? version : null
  } catch {
    return null
  }
}

/** 解析 `nvm list available` 的表格。只认整格就是版本号的行，alpha 之类的非正式版直接跳过。 */
export function parseAvailable(output: string): string[] {
  const seen = new Set<string>()
  const versions: string[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes('|')) continue
    if (/^\s*\|?[\s-]+\|/.test(line) && !/\d/.test(line)) continue
    for (const cell of line.split('|')) {
      const value = cell.trim().replace(/^v/, '')
      if (!VERSION.test(value) || seen.has(value)) continue
      seen.add(value)
      versions.push(value)
    }
  }
  return versions.sort((a, b) => {
    const left = a.split('.').map(Number)
    const right = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) {
      if (left[i] !== right[i]) return right[i] - left[i]
    }
    return 0
  })
}

export async function readSnapshot(onLine?: LineSink): Promise<NvmSnapshot> {
  const exePath = resolveExe()
  const settings = exePath
    ? readSettings(exePath)
    : { root: null, symlink: null, mirror: null, npmMirror: null }
  if (!exePath) {
    return {
      exePath: null,
      root: settings.root,
      symlink: settings.symlink,
      mirror: settings.mirror,
      npmMirror: settings.npmMirror,
      current: null,
      installed: []
    }
  }

  const listed = await runNvm(exePath, ['list'], onLine)
  const installed = parseList(listed.output)
  const current = resolveCurrentVersion(settings.symlink, installed)
  // 星号缺失时用软链接补出当前版本，列表里的「当前」徽标也要跟着标上
  for (const item of installed) item.current = item.version === current
  return {
    exePath,
    root: settings.root,
    symlink: settings.symlink,
    mirror: settings.mirror,
    npmMirror: settings.npmMirror,
    current,
    installed
  }
}

/* ---------- 镜像 ---------- */

const TIMEOUT_MS = 15_000

/** 读某镜像 `latest/SHASUMS256.txt`，取出它认为的最新版本。取不到返回 null。 */
async function probeLatest(nodeUrl: string): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${nodeUrl}latest/SHASUMS256.txt`, {
      signal: controller.signal,
      redirect: 'follow'
    })
    if (!res.ok) return null
    const text = await res.text()
    // 从 `node-v<ver>-arm64.msi` 这类行里取版本号
    const match = text.match(/node-v(\d+\.\d+\.\d+)-[^\s]*\.msi/)
    return match?.[1] ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 列出候选镜像，并标注各自的 latest 版本和哪个正在用。 */
export async function listMirrors(): Promise<MirrorOption[]> {
  const exePath = resolveExe()
  const current = exePath ? readSettings(exePath).mirror : null
  const normalize = (url: string): string => url.replace(/\/+$/, '').toLowerCase()
  const activeUrl = current ? normalize(current) : null

  return Promise.all(
    MIRRORS.map(async (item) => ({
      name: item.name,
      url: item.url,
      npmUrl: item.npmUrl,
      latest: await probeLatest(item.url),
      active: activeUrl !== null && normalize(item.url) === activeUrl
    }))
  )
}

/**
 * 就地改写 settings.txt 里的镜像两行，其余行原样保留。
 *
 * 为什么不用 `nvm node_mirror` 命令：nvm 1.2.2 的 saveSettings() 会整份重写文件，
 * 但它漏写了 `path`（只写 `originalpath`），于是每切一次镜像，软链接配置就从
 * settings.txt 消失。功能上 nvm use 依赖环境变量还能跑，但配置被破坏是不可接受的。
 *
 * 这里自己改两行：保留原有全部键值、保留 CRLF；若 `path` 已缺失则用环境变量补回。
 */
export function writeMirrorSettings(
  file: string,
  nodeUrl: string,
  npmUrl: string
): { content: string; restoredPath: boolean } {
  const original = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(/\r?\n/)

  let setNode = false
  let setNpm = false
  const out: string[] = []
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_]+)\s*:/)
    const key = match?.[1]?.toLowerCase()
    if (key === 'node_mirror') {
      out.push(`node_mirror: ${nodeUrl}`)
      setNode = true
      continue
    }
    if (key === 'npm_mirror') {
      out.push(`npm_mirror: ${npmUrl}`)
      setNpm = true
      continue
    }
    out.push(line)
  }

  // 去掉尾部空行，稍后统一补一个换行
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()

  if (!setNode) out.push(`node_mirror: ${nodeUrl}`)
  if (!setNpm) out.push(`npm_mirror: ${npmUrl}`)

  // path 被 nvm 的 bug 抹掉时补回来，否则界面和后续读配置都会丢软链接
  let restoredPath = false
  const hasPath = out.some((line) => /^\s*path\s*:/i.test(line))
  const envSymlink = process.env.NVM_SYMLINK
  if (!hasPath && envSymlink) {
    out.push(`path: ${envSymlink}`)
    restoredPath = true
  }

  return { content: `${out.join(eol)}${eol}`, restoredPath }
}

/**
 * 切换镜像。自己改 settings.txt —— 见 writeMirrorSettings 里对上游 bug 的说明。
 * 改前备份，改后重新读一遍校验；不一致就恢复备份并报错。
 */
export async function setMirror(
  nodeUrl: unknown,
  npmUrl: unknown,
  onLine?: LineSink
): Promise<NvmSnapshot> {
  const node = assertMirrorUrl(nodeUrl)
  const npm = assertMirrorUrl(npmUrl)
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')

  const settingsFile = join(dirname(exePath), 'settings.txt')
  if (!existsSync(settingsFile)) throw new Error(`找不到 ${settingsFile}`)

  onLine?.(`准备切换到 node_mirror=${node}`)
  const original = readFileSync(settingsFile, 'utf8')
  const backup = `${settingsFile}.bak`
  try {
    copyFileSync(settingsFile, backup)
    onLine?.(`已备份 settings.txt 到 ${backup}`)
  } catch {
    onLine?.('备份 settings.txt 失败，继续切换')
  }

  const { content, restoredPath } = writeMirrorSettings(settingsFile, node, npm)
  writeFileSync(settingsFile, content, 'utf8')
  if (restoredPath) onLine?.('检测到 settings.txt 缺少 path 行，已按 NVM_SYMLINK 补回')

  const after = readSettings(exePath)
  const same = (a: string | null, b: string): boolean =>
    (a ?? '').replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase()
  if (!same(after.mirror, node) || !same(after.npmMirror, npm)) {
    // 校验失败就恢复原文件，别留下半成品配置
    writeFileSync(settingsFile, original, 'utf8')
    throw new Error(
      `镜像写入后校验不一致，已恢复原配置：node=${after.mirror ?? '空'}，npm=${after.npmMirror ?? '空'}`
    )
  }
  onLine?.('镜像已切换并校验通过')

  return readSnapshot()
}

function assertMirrorUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) throw new Error('镜像地址不能为空')
  const value = url.trim()
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('镜像地址不是合法 URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('镜像地址只支持 http 或 https')
  }
  return value
}

/* ---------- 可安装版本 ---------- */

interface IndexEntry {
  version?: string
  date?: string
  lts?: string | boolean
  files?: string[]
}

/** 列表最多展示这么多个版本。602 个全列出来界面会糊成一片。 */
const MAX_LIST = 60

/**
 * 从镜像的 index.json 取真实存在的版本。
 *
 * `nvm list available` 会列出没有 64 位 Windows 包的版本（0.12.x 之类），
 * 点了必然装不上。这里只保留 files 里确实有 `win-x64-zip` 的，
 * 并排除 alpha / rc 这类预发布。
 */
export async function listInstallable(onLine?: LineSink): Promise<InstallableVersion[]> {
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')
  const mirror = readSettings(exePath).mirror ?? 'https://nodejs.org/dist/'

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS * 2)
  try {
    const res = await fetch(`${mirror}index.json`, {
      signal: controller.signal,
      redirect: 'follow'
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const parsed = (await res.json()) as unknown
    if (!Array.isArray(parsed)) throw new Error('index.json 格式不对')

    const seen = new Set<string>()
    const result: InstallableVersion[] = []
    for (const raw of parsed as IndexEntry[]) {
      const version = (raw.version ?? '').replace(/^v/, '')
      if (!VERSION.test(version)) continue
      if (!Array.isArray(raw.files) || !raw.files.includes('win-x64-zip')) continue
      if (seen.has(version)) continue
      seen.add(version)
      result.push({
        version,
        date: raw.date ?? '',
        lts: raw.lts ?? false,
        fromIndex: true
      })
    }

    if (result.length === 0) throw new Error('index.json 里没有可用的 64 位 Windows 版本')

    return result
      .sort((a, b) => {
        const left = a.version.split('.').map(Number)
        const right = b.version.split('.').map(Number)
        for (let i = 0; i < 3; i++) {
          if ((left[i] ?? 0) !== (right[i] ?? 0)) return (right[i] ?? 0) - (left[i] ?? 0)
        }
        return 0
      })
      .slice(0, MAX_LIST)
  } catch (error) {
    // 回退到 nvm 自带列表，并明确告诉用户这份列表可能含装不上的版本
    const text = error instanceof Error ? error.message : String(error)
    onLine?.(`无法从镜像读取版本列表（${text}），改用 nvm 自带列表`)
    const fallback = await runNvm(exePath, ['list', 'available'])
    const parsed = parseAvailable(ensureOk(fallback, ['list', 'available']))
    onLine?.('注意：nvm 自带列表可能包含没有 64 位 Windows 包的版本')
    return parsed.map((version) => ({ version, date: '', lts: false, fromIndex: false }))
  } finally {
    clearTimeout(timer)
  }
}

export async function useVersion(version: unknown, onLine?: LineSink): Promise<string> {
  const value = assertVersion(version, 'use')
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')
  const result = await runNvm(exePath, ['use', value], onLine)
  return ensureOk(result, ['use', value])
}

export async function installVersion(version: unknown, onLine?: LineSink): Promise<string> {
  const value = assertVersion(version, 'install')
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')
  const result = await runNvm(exePath, ['install', value], onLine)
  return ensureOk(result, ['install', value])
}

export async function uninstallVersion(version: unknown, onLine?: LineSink): Promise<string> {
  const value = assertVersion(version, 'uninstall')
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')
  const result = await runNvm(exePath, ['uninstall', value], onLine)
  return ensureOk(result, ['uninstall', value])
}

/* ---------- 全局包 ---------- */

/** npm 与 corepack 随 Node 一起装，删了会把该版本的 npm 弄坏，不允许在这里卸载。 */
const BUILTIN_PACKAGES = new Set(['npm', 'corepack'])

/** 只接受具体版本号，不接受 lts / latest 这类别名。 */
function assertExactVersion(version: unknown): string {
  if (typeof version !== 'string' || !VERSION.test(version.trim())) {
    throw new Error('版本号无效，需要具体版本号，例如 24.9.0')
  }
  return version.trim()
}

/** 把版本号映射到 nvm 的版本目录 `<root>\v<version>`。 */
export function versionDirOf(version: unknown): string {
  const value = assertExactVersion(version)
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')
  const root = readSettings(exePath).root
  if (!root) throw new Error('找不到 nvm 根目录（settings.txt 里缺少 root）')
  return join(root, `v${value}`)
}

/**
 * 读某个版本目录下 `node_modules` 里的全局包。
 *
 * 纯读盘，不调用 npm：npm 自己列全局包要启动一次 node，慢且依赖该版本能跑。
 * 目录不存在返回空数组；缺 package.json 或 JSON 损坏的条目直接跳过 ——
 * 半装完的包不该让整份列表失败。
 */
export async function readGlobalPackages(versionDir: string): Promise<NvmPackage[]> {
  const modules = join(versionDir, 'node_modules')
  if (!existsSync(modules)) return []

  let entries: Dirent[]
  try {
    entries = await readdir(modules, { withFileTypes: true })
  } catch {
    return []
  }

  const packages: NvmPackage[] = []
  const readOne = (dir: string, fallbackName: string): void => {
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) return
    let parsed: unknown
    try {
      const text = readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const data = parsed as { name?: unknown; version?: unknown; description?: unknown }
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : fallbackName
    const version = typeof data.version === 'string' ? data.version : ''
    const description = typeof data.description === 'string' ? data.description : ''
    packages.push({ name, version, description, dir, manifest })
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const full = join(modules, entry.name)
    if (entry.name.startsWith('@')) {
      let scoped: Dirent[]
      try {
        scoped = await readdir(full, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of scoped) {
        if (child.name.startsWith('.')) continue
        if (!child.isDirectory() && !child.isSymbolicLink()) continue
        readOne(join(full, child.name), `${entry.name}/${child.name}`)
      }
      continue
    }
    readOne(full, entry.name)
  }

  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

/** 列出某个已安装版本的全局包。 */
export async function listGlobalPackages(version: unknown): Promise<NvmPackage[]> {
  const value = assertExactVersion(version)
  const dir = versionDirOf(value)
  if (!existsSync(dir)) {
    throw new Error(`找不到 Node ${value} 的安装目录：${dir}`)
  }
  return readGlobalPackages(dir)
}

/** 全局包名白名单：普通名或 `@scope/name`，不含空白与路径分隔符。 */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

export function assertPackageName(name: unknown): string {
  if (typeof name !== 'string' || !PACKAGE_NAME.test(name.trim())) {
    throw new Error('包名无效')
  }
  return name.trim()
}

/** 卸载前的校验：内置包拒绝，且必须是该版本当前确实存在的全局包。 */
export function assertRemovablePackage(name: unknown, packages: NvmPackage[]): string {
  const value = assertPackageName(name)
  if (BUILTIN_PACKAGES.has(value)) {
    throw new Error('npm / corepack 是 Node 自带的，不能在这里卸载')
  }
  if (!packages.some((item) => item.name === value)) {
    throw new Error(`这个版本里没有全局包 ${value}`)
  }
  return value
}

/** 用指定版本自带的 npm.cmd 跑命令。PATH 前置版本目录，避免误用别的版本。 */
function runNpm(
  npmCmd: string,
  cwd: string,
  args: string[],
  onLine?: LineSink
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const command = `"${npmCmd}" ${args.map((item) => `"${item}"`).join(' ')}`
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: {
        ...process.env,
        PATH: `${cwd}${delimiter}${process.env.PATH ?? ''}`
      }
    })

    let output = ''
    let pending = ''
    const consume = (chunk: string): void => {
      output += chunk
      if (!onLine) return
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) onLine(line.trimEnd())
      }
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', consume)
    child.stderr?.on('data', consume)
    child.on('error', (error) => reject(new Error(`无法启动 npm：${error.message}`)))
    child.on('close', (code) => {
      if (onLine && pending.trim()) onLine(pending.trimEnd())
      resolve({ code: code ?? -1, output })
    })
  })
}

/**
 * 用该版本自带的 npm 卸载一个全局包。
 *
 * 包名先过白名单，再确认它确实在该版本的全局包列表里 ——
 * 不信任渲染进程传来的任何名字，避免拼出别的 npm 命令或误删别的包。
 */
export async function uninstallGlobalPackage(
  version: unknown,
  name: unknown,
  onLine?: LineSink
): Promise<null> {
  const value = assertExactVersion(version)
  const dir = versionDirOf(value)
  const packages = await readGlobalPackages(dir)
  const pkgName = assertRemovablePackage(name, packages)

  const npmCmd = join(dir, 'npm.cmd')
  if (!existsSync(npmCmd)) {
    throw new Error(`找不到 Node ${value} 自带的 npm：${npmCmd}`)
  }

  onLine?.(`准备从 v${value} 卸载全局包 ${pkgName}`)
  const result = await runNpm(npmCmd, dir, ['uninstall', '-g', pkgName], onLine)
  const text = result.output.trim()
  if (result.code !== 0 || /npm (?:ERR!|error)/i.test(text)) {
    throw new Error(text || `npm uninstall -g ${pkgName} 退出码 ${result.code}`)
  }
  onLine?.(`已卸载全局包 ${pkgName}`)
  return null
}
