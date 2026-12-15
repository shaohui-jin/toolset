import { access, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { ImageFormat, ImageSaveInput, ImageSaveResult, PickedImage } from '../shared/contract'

/**
 * 图片压缩的文件侧。
 *
 * 编解码全在渲染进程做（canvas 的 image/webp 支持比任何 Node 库都稳，也不用装依赖），
 * 主进程只负责两件事：把选中的图片读成 base64 交给页面、把页面压好的字节写回磁盘。
 */

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
}

const EXT: Record<ImageFormat, string> = { webp: 'webp', jpeg: 'jpg', png: 'png' }

/** 单张图上限。base64 会让体积膨胀约 1/3，再大就会把渲染进程顶住。 */
const MAX_BYTES = 30 * 1024 * 1024

export async function pick(paths: string[]): Promise<PickedImage[]> {
  const result: PickedImage[] = []
  for (const path of paths) {
    const ext = extname(path).toLowerCase()
    const mime = MIME[ext]
    if (!mime) continue
    const info = await stat(path).catch(() => null)
    if (!info || !info.isFile()) continue
    if (info.size > MAX_BYTES) {
      throw new Error(`${basename(path)} 超过 30MB，先手动压小再试`)
    }
    const buffer = await readFile(path).catch(() => null)
    if (!buffer) continue
    result.push({
      path,
      name: basename(path),
      size: buffer.length,
      base64: buffer.toString('base64'),
      mime
    })
  }
  return result
}

function assertFormat(format: unknown): asserts format is ImageFormat {
  if (format !== 'webp' && format !== 'jpeg' && format !== 'png') {
    throw new Error('输出格式只能是 webp、jpeg 或 png')
  }
}

/**
 * 选一个不冲突的输出路径。
 *
 * 先试 `原名.min.ext` 本身，占用后才退到 `原名-2.min.ext`。
 * 原先循环从 2 开始，导致第一次保存就落到 -2，`xxx.min.webp` 永远不会生成。
 */
async function uniquePath(target: string): Promise<string> {
  try {
    await access(target)
  } catch {
    return target
  }

  const dir = dirname(target)
  const ext = extname(target)
  const stem = basename(target, ext)
  for (let index = 2; index < 1000; index++) {
    const candidate = join(dir, `${stem}-${index}${ext}`)
    // 用 access 只探测存在性，不为判断存在把整张图读进内存。
    try {
      await access(candidate)
    } catch {
      return candidate
    }
  }
  throw new Error('同名文件太多，换个输出目录试试')
}

export async function save(input: ImageSaveInput): Promise<ImageSaveResult> {
  if (typeof input?.sourcePath !== 'string' || !input.sourcePath) {
    throw new Error('缺少原图路径')
  }
  assertFormat(input.format)

  let buffer: Buffer
  try {
    buffer = Buffer.from(String(input.base64 ?? ''), 'base64')
  } catch {
    throw new Error('图片数据无效')
  }
  if (buffer.length === 0) throw new Error('图片数据为空')

  const dir = dirname(input.sourcePath)
  const stem = basename(input.sourcePath, extname(input.sourcePath))
  const wanted = join(dir, `${stem}.min.${EXT[input.format]}`)
  const target = await uniquePath(wanted)
  await writeFile(target, buffer)
  return { path: target, size: buffer.length }
}
