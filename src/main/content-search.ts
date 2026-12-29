import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import type { ContentHit, ContentSearchOptions, ContentSearchResult } from '../shared/contract'
import { shouldSkipDir } from './path-rules.ts'

/**
 * 按文件内容搜索。
 *
 * 不建常驻全文索引：按需递归当前目录，边读边匹配，结果有上限。
 * 跳过依赖 / 构建产物目录（与建文件名索引同一套规则），跳过二进制、
 * 超大文件；UTF-8 解不开时回退 GBK，照顾中文 Windows 里的旧文件。
 */

const MAX_FILE_BYTES = 1_500_000
const MAX_FILES = 20_000
const MAX_DEPTH = 12
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500
/** 单条摘要最大长度（字符）；超出时围绕命中位置截取。 */
const SNIPPET_MAX = 220

const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'pdf',
  'zip',
  'gz',
  'tgz',
  '7z',
  'rar',
  'jar',
  'war',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'wasm',
  'mp3',
  'mp4',
  'mov',
  'avi',
  'wav',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'class',
  'pyc',
  'db',
  'sqlite',
  'sqlite3'
])

export interface LineMatcher {
  /** 返回匹配位置，没有返回 -1。 */
  find(line: string): number
}

let cancelRequested = false

/** 取消当前正在进行的搜索；下一次 searchContent 会重置。 */
export function cancelSearch(): void {
  cancelRequested = true
}

export function normalizeExtensions(input: string[] | undefined): string[] {
  const list = Array.isArray(input) ? input : []
  return [
    ...new Set(
      list
        .map((item) => item.trim().replace(/^\./, '').toLowerCase())
        .filter((item) => item.length > 0)
    )
  ]
}

/** 编译匹配器：正则按用户原样解释，普通文本默认忽略大小写。 */
export function createMatcher(
  keyword: string,
  regex: boolean,
  caseSensitive: boolean
): LineMatcher {
  const needle = keyword.trim()
  if (!needle) throw new Error('请输入要搜索的内容')
  if (regex) {
    let re: RegExp
    try {
      re = new RegExp(needle, caseSensitive ? '' : 'i')
    } catch (error) {
      throw new Error(`正则表达式无效：${error instanceof Error ? error.message : String(error)}`)
    }
    return {
      find(line) {
        const match = re.exec(line)
        return match ? match.index : -1
      }
    }
  }
  const target = caseSensitive ? needle : needle.toLowerCase()
  return {
    find(line) {
      return (caseSensitive ? line : line.toLowerCase()).indexOf(target)
    }
  }
}

function clipSnippet(line: string, index: number): string {
  const trimmed = line.trim()
  if (trimmed.length <= SNIPPET_MAX) return trimmed
  const leading = line.length - line.trimStart().length
  const relative = Math.max(0, index - leading)
  const start = Math.max(0, Math.min(relative - 60, trimmed.length - SNIPPET_MAX))
  const end = Math.min(trimmed.length, start + SNIPPET_MAX)
  return `${start > 0 ? '…' : ''}${trimmed.slice(start, end).trim()}${end < trimmed.length ? '…' : ''}`
}

/** 在一个文件的文本里逐行匹配。导出为纯函数便于单测。 */
export function matchText(
  content: string,
  meta: { path: string; name: string; size: number; mtime: number },
  matcher: LineMatcher,
  limit: number
): ContentHit[] {
  const hits: ContentHit[] = []
  if (limit <= 0) return hits
  const lines = content.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (!line) continue
    const at = matcher.find(line)
    if (at < 0) continue
    hits.push({
      path: meta.path,
      name: meta.name,
      line: index + 1,
      text: clipSnippet(line, at),
      size: meta.size,
      mtime: meta.mtime
    })
    if (hits.length >= limit) break
  }
  return hits
}

/** 文本解码：优先 UTF-8，非法 UTF-8 再按 GBK（中文 Windows 旧文件常见）。 */
export function decodeText(buffer: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // 继续尝试 GBK
  }
  try {
    return new TextDecoder('gbk').decode(buffer)
  } catch {
    return null
  }
}

function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8000)
  for (let index = 0; index < end; index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

interface WalkContext {
  matcher: LineMatcher
  exts: string[]
  limit: number
  hits: ContentHit[]
  scannedFiles: number
  truncated: boolean
  cancelled: boolean
}

async function walk(dir: string, depth: number, ctx: WalkContext): Promise<void> {
  if (depth > MAX_DEPTH || ctx.cancelled || ctx.truncated) return
  if (cancelRequested) {
    ctx.cancelled = true
    return
  }
  let items
  try {
    items = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const item of items) {
    if (ctx.cancelled || ctx.truncated) return
    if (cancelRequested) {
      ctx.cancelled = true
      return
    }
    const lower = item.name.toLowerCase()
    const full = join(dir, item.name)

    if (item.isDirectory()) {
      if (shouldSkipDir(lower, 'project')) continue
      await walk(full, depth + 1, ctx)
      continue
    }
    if (!item.isFile()) continue

    const ext = extname(lower).replace(/^\./, '')
    if (ctx.exts.length > 0 && !ctx.exts.includes(ext)) continue
    if (BINARY_EXTENSIONS.has(ext)) continue

    if (ctx.scannedFiles >= MAX_FILES) {
      ctx.truncated = true
      return
    }

    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }
    if (info.size > MAX_FILE_BYTES) continue

    ctx.scannedFiles += 1
    let buffer: Buffer
    try {
      buffer = await readFile(full)
    } catch {
      continue
    }
    if (looksBinary(buffer)) continue
    const text = decodeText(buffer)
    if (text === null) continue

    const remaining = ctx.limit - ctx.hits.length
    if (remaining <= 0) {
      ctx.truncated = true
      return
    }
    const found = matchText(
      text,
      { path: full, name: item.name, size: info.size, mtime: info.mtimeMs },
      ctx.matcher,
      remaining
    )
    ctx.hits.push(...found)
    if (ctx.hits.length >= ctx.limit) {
      ctx.truncated = true
      return
    }
  }
}

/** 解析并执行一次内容搜索。root 必须是存在的目录。 */
export async function searchContent(options: ContentSearchOptions): Promise<ContentSearchResult> {
  const startedAt = Date.now()
  cancelRequested = false

  const rawRoot = options.root?.trim() ?? ''
  const keyword = options.keyword?.trim() ?? ''
  if (!rawRoot) throw new Error('先选择要搜索的目录')
  const root = resolve(rawRoot)
  let rootInfo
  try {
    rootInfo = await stat(root)
  } catch {
    throw new Error('要搜索的目录不存在或无法访问')
  }
  if (!rootInfo.isDirectory()) throw new Error('要搜索的路径不是目录')

  const exts = normalizeExtensions(options.extensions)
  const requested =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.floor(options.limit)
      : DEFAULT_LIMIT
  const limit = Math.min(Math.max(requested, 1), MAX_LIMIT)
  const matcher = createMatcher(keyword, Boolean(options.regex), Boolean(options.caseSensitive))

  const ctx: WalkContext = {
    matcher,
    exts,
    limit,
    hits: [],
    scannedFiles: 0,
    truncated: false,
    cancelled: false
  }

  await walk(root, 0, ctx)

  return {
    hits: ctx.hits,
    truncated: ctx.truncated,
    cancelled: ctx.cancelled,
    scannedFiles: ctx.scannedFiles,
    elapsedMs: Date.now() - startedAt
  }
}

/** 测试与调用方：判断目录是否会被跳过（与建索引规则不同，只跳依赖和产物）。 */
export function isSkippedContentDir(name: string): boolean {
  return shouldSkipDir(name.toLowerCase(), 'project')
}
