import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { NvmInstalled, NvmSnapshot } from '../shared/contract'

const VERSION = /^\d+\.\d+\.\d+$/
const INSTALL_ALIASES = new Set(['lts', 'latest'])
const USE_ALIASES = new Set(['lts', 'latest', 'newest'])

/** nvm-windows 装在别处时，`where.exe nvm` 会先命中它；这是这台机器上的兜底位置。 */
const FALLBACK_EXE = 'D:\\nvm\\nvm.exe'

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
}

/** 读 nvm.exe 旁边的 settings.txt。键名是 `root` / `path` / `node_mirror`。 */
export function readSettings(exePath: string): Settings {
  const file = join(dirname(exePath), 'settings.txt')
  const empty: Settings = { root: null, symlink: null, mirror: null }
  if (!existsSync(file)) return empty

  const map = new Map<string, string>()
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_]+)\s*:\s*(.+?)\s*$/)
    if (match) map.set(match[1].toLowerCase(), match[2])
  }
  return {
    root: map.get('root') ?? null,
    symlink: map.get('path') ?? null,
    mirror: map.get('node_mirror') ?? null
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
  const settings = exePath ? readSettings(exePath) : { root: null, symlink: null, mirror: null }
  if (!exePath) {
    return {
      exePath: null,
      root: settings.root,
      symlink: settings.symlink,
      mirror: settings.mirror,
      current: null,
      installed: []
    }
  }

  const listed = await runNvm(exePath, ['list'], onLine)
  const installed = parseList(listed.output)
  return {
    exePath,
    root: settings.root,
    symlink: settings.symlink,
    mirror: settings.mirror,
    current: installed.find((item) => item.current)?.version ?? null,
    installed
  }
}

export async function listAvailable(onLine?: LineSink): Promise<string[]> {
  const exePath = resolveExe()
  if (!exePath) throw new Error('没有找到 nvm.exe')
  const result = await runNvm(exePath, ['list', 'available'], onLine)
  return parseAvailable(ensureOk(result, ['list', 'available']))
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
