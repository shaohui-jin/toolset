import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { promisify } from 'node:util'

/**
 * PATH 环境变量体检。
 *
 * 只读：拆当前进程继承到的 PATH，标出失效目录与重复项；
 * 再用 where.exe 看几个常见开发命令实际解析到哪几个位置，
 * 判断有没有被更靠前的旧版本遮蔽。不改任何系统变量。
 */

const execFileAsync = promisify(execFile)

/** 检查遮蔽的常见开发命令；不需要全部找到。 */
export const CHECKED_COMMANDS = ['node', 'npm', 'git', 'python', 'java', 'go']

export interface PathEntryInfo {
  path: string
  /** 目录当前是否存在。 */
  exists: boolean
  /** 前面是否已经出现过（Windows 下不区分大小写）。 */
  duplicate: boolean
}

export interface PathCommandInfo {
  name: string
  /** where.exe 列出的全部位置，第一行是实际生效的。 */
  matches: string[]
}

export interface PathFacts {
  entries: PathEntryInfo[]
  commands: PathCommandInfo[]
  error: string | null
}

/** 拆分 PATH：分号分隔，去空白与包裹引号，丢弃空项。 */
export function splitPathList(raw: string): string[] {
  return raw
    .split(';')
    .map((item) =>
      item
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim()
    )
    .filter((item) => item.length > 0)
}

/** 逐项检查存在性与重复。isDir 注入便于单测。 */
export function analyzePath(raw: string, isDir: (path: string) => boolean): PathEntryInfo[] {
  const seen = new Set<string>()
  return splitPathList(raw).map((path) => {
    const key = path.toLowerCase()
    const duplicate = seen.has(key)
    seen.add(key)
    let exists = false
    try {
      exists = isDir(path)
    } catch {
      exists = false
    }
    return { path, exists, duplicate }
  })
}

/** 解析 where.exe 的输出：去空行、去重、保持顺序（首行生效）。 */
export function parseWhereOutput(stdout: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const path = line.trim()
    if (!path) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(path)
  }
  return out
}

async function whereCommand(name: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('where.exe', [name], {
      timeout: 4000,
      windowsHide: true
    })
    return parseWhereOutput(stdout)
  } catch {
    // 找不到命令时 where.exe 返回非零，不是错误。
    return []
  }
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory()
}

/** 采集当前 PATH 事实。任何异常都落到 error 里，不影响体检其它项。 */
export async function collect(): Promise<PathFacts> {
  try {
    const raw = process.env.Path ?? process.env.PATH ?? ''
    const entries = analyzePath(raw, isDirectory)
    const results = await Promise.all(
      CHECKED_COMMANDS.map(async (name) => ({ name, matches: await whereCommand(name) }))
    )
    return {
      entries,
      commands: results.filter((item) => item.matches.length > 0),
      error: null
    }
  } catch (error) {
    return {
      entries: [],
      commands: [],
      error: error instanceof Error ? error.message : String(error ?? '未知错误')
    }
  }
}
