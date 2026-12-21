import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { ArchiveEntry, ArchiveListing } from '../shared/contract'

const execFileAsync = promisify(execFile)

/**
 * 压缩包直接浏览。
 *
 * 用 Windows 自带的 tar.exe（Win10 1803 起内置，且能读 zip）而不是引一个
 * zip 库：这个功能只需要「列目录」和「取单个文件」，为它加依赖不划算。
 *
 * `tar -tf` 写到管道里的文件名是系统 ANSI 代码页，不是 UTF-8。
 * 中文 Windows 上是 GBK：按 UTF-8 读会把「必读.txt」变成乱码，
 * 单文件提取再把乱码路径交回去，tar 就找不到这个文件。
 * 列表输出按 ACP 解码。解压本身走 Unicode 参数，文件名是对的，不用改。
 *
 * 7z 需要外部程序，检测不到就明确说「没装」，不假装支持。
 */

/** tar / 7z 列表常见代码页。查不到或不支持时按 UTF-8 读。 */
const CODE_PAGE_LABEL: Record<number, string> = {
  936: 'gbk',
  54936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  65001: 'utf-8',
  1252: 'windows-1252'
}

let cachedCodePage: number | null = null

/** 支持的扩展名。7z 单独标注，因为需要外部程序。 */
const SUPPORTED = ['.zip', '.tar', '.tar.gz', '.tgz', '.tar.bz2', '.7z']

export function isSupportedArchive(path: string): boolean {
  const lower = path.toLowerCase()
  return SUPPORTED.some((ext) => lower.endsWith(ext))
}

/** 7z 只认 7z 扩展名，其余交给 tar。 */
function needs7z(path: string): boolean {
  return path.toLowerCase().endsWith('.7z')
}

async function has7z(): Promise<boolean> {
  try {
    await execFileAsync('7z', ['i'], { windowsHide: true, timeout: 4000 })
    return true
  } catch {
    return false
  }
}

/**
 * 列内容。
 *
 * tar 只给路径列表，没有大小和类型。大小要逐条 stat 临时解压出来的文件，
 * 代价太大 —— 所以只给路径，大小留空。用户真正要看的是「里面有没有那个文件」。
 */
export async function list(path: string): Promise<ArchiveListing> {
  if (!existsSync(path)) throw new Error('文件不存在')
  const info = statSync(path)
  if (!info.isFile()) throw new Error('这是个目录，不是压缩包')

  const name = basename(path)
  const base: ArchiveListing = {
    path,
    name,
    size: info.size,
    entries: [],
    format: 'tar'
  }

  if (needs7z(path)) {
    if (!(await has7z())) {
      throw new Error('这个 7z 需要外部程序 7z.exe，本机没找到。装 7-Zip 后再试，或先解压')
    }
    return { ...base, format: '7z', entries: await list7z(path) }
  }

  let stdout = ''
  try {
    const result = await execFileAsync('tar', ['-tf', path], {
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'buffer'
    })
    stdout = decodeArchiveOutput(asBytes(result.stdout), await systemCodePage())
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    // tar 对损坏文件会往 stderr 吐一堆，这里只取第一句有用的。
    throw new Error(`读不了这个压缩包：${text.split(/\r?\n/)[0] ?? '格式不支持'}`)
  }

  return { ...base, entries: parseListing(stdout) }
}

/**
 * 把 tar / 7z 的列表字节按指定代码页解成字符串。
 *
 * 不能用「是合法 UTF-8 就当 UTF-8」：`目录` 的 GBK 字节恰好也是合法 UTF-8，
 * 会显示成 `Ŀ¼`。代码页由调用方传入，测试才能不依赖本机 ACP。
 */
export function decodeArchiveOutput(buffer: Buffer, codePage: number): string {
  const label = CODE_PAGE_LABEL[codePage] ?? 'utf-8'
  try {
    return new TextDecoder(label).decode(buffer)
  } catch {
    return buffer.toString('utf8')
  }
}

function asBytes(stdout: string | Buffer): Buffer {
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, 'binary')
}

/** 系统 ANSI 代码页。读一次就缓存，列表时不必每次查注册表。 */
async function systemCodePage(): Promise<number> {
  if (cachedCodePage !== null) return cachedCodePage
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
      { windowsHide: true, timeout: 4000, encoding: 'utf8' }
    )
    const match = stdout.match(/ACP\s+REG_SZ\s+(\d+)/i)
    const page = match ? Number(match[1]) : Number.NaN
    cachedCodePage = Number.isInteger(page) && page > 0 ? page : 65001
  } catch {
    cachedCodePage = 65001
  }
  return cachedCodePage
}

/**
 * 把 tar 的路径列表整理成条目。
 *
 * tar 输出的是「每个文件一行」，目录以 `/` 结尾。这里保留完整路径，
 * 由界面自己建树 —— 和 process-tree 一样，树的逻辑放前端更好调。
 */
export function parseListing(output: string): ArchiveEntry[] {
  const seen = new Set<string>()
  const entries: ArchiveEntry[] = []

  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    // tar 有时会输出 `./a/b`，统一去掉开头的 ./
    const path = line.replace(/^\.\//, '')
    if (!path || seen.has(path)) continue
    seen.add(path)

    const isDir = path.endsWith('/')
    const clean = isDir ? path.slice(0, -1) : path
    if (!clean) continue

    entries.push({
      path: clean,
      name: clean.split('/').pop() ?? clean,
      dir: isDir,
      /** 压缩后的大小 tar 拿不到，留 null 由界面显示「—」。 */
      size: null
    })
  }

  // 目录在前、同级按名字排，和资源管理器一致。
  return entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return a.path.localeCompare(b.path)
  })
}

async function list7z(path: string): Promise<ArchiveEntry[]> {
  const { stdout } = await execFileAsync('7z', ['l', '-slt', path], {
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'buffer'
  })
  const text = decodeArchiveOutput(asBytes(stdout), await systemCodePage())

  const entries: ArchiveEntry[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const get = (key: string): string | null => {
      const match = block.match(new RegExp(`^${key} = (.*)$`, 'm'))
      return match?.[1]?.trim() ?? null
    }
    const filePath = get('Path')
    if (!filePath) continue
    const dir = get('Folder') === '+'
    const sizeText = get('Size')
    entries.push({
      path: filePath.replace(/\\/g, '/'),
      name: filePath.split(/[\\/]/).pop() ?? filePath,
      dir,
      size: sizeText && /^\d+$/.test(sizeText) ? Number(sizeText) : null
    })
  }
  return entries
}

/**
 * 提取单个文件到临时目录，返回其路径。
 *
 * 不整包解压：用户常常只想看压缩包里的某一个文件，
 * 整包解压一个 2GB 的包要好几分钟。
 */
export async function extractOne(archivePath: string, innerPath: string): Promise<string> {
  if (!existsSync(archivePath)) throw new Error('压缩包不在了')
  // 防路径穿越：解压目标必须落在临时目录里，不能带 ../
  if (innerPath.includes('..')) throw new Error('路径不合法')

  const dir = await mkdtemp(join(tmpdir(), 'toolset-unzip-'))

  try {
    if (needs7z(archivePath)) {
      if (!(await has7z())) throw new Error('需要 7z.exe，本机没找到')
      await execFileAsync('7z', ['x', archivePath, innerPath, `-o${dir}`, '-y'], {
        windowsHide: true,
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024
      })
    } else {
      await execFileAsync('tar', ['-xf', archivePath, '-C', dir, innerPath], {
        windowsHide: true,
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024
      })
    }

    const target = join(dir, innerPath)
    if (!existsSync(target)) {
      throw new Error(`压缩包里没有 ${innerPath}`)
    }
    return target
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw error instanceof Error ? error : new Error(String(error))
  }
}

/** 提取整包到用户选的目录。调用方负责让用户选目录。 */
export async function extractAll(archivePath: string, destDir: string): Promise<number> {
  if (!existsSync(archivePath)) throw new Error('压缩包不在了')
  mkdirSync(destDir, { recursive: true })

  if (needs7z(archivePath)) {
    if (!(await has7z())) throw new Error('需要 7z.exe，本机没找到')
    await execFileAsync('7z', ['x', archivePath, `-o${destDir}`, '-y'], {
      windowsHide: true,
      timeout: 300000,
      maxBuffer: 8 * 1024 * 1024
    })
    return 0
  }

  await execFileAsync('tar', ['-xf', archivePath, '-C', destDir], {
    windowsHide: true,
    timeout: 300000,
    maxBuffer: 8 * 1024 * 1024
  })
  return 0
}
