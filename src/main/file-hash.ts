import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { FileHashResult } from '../shared/contract'

/**
 * 计算文件的 SHA-256 与 MD5。
 *
 * 一次顺序读盘同时喂给两个哈希，大文件不会读两遍；流式读，不会把整个文件塞进内存。
 * 单独成模块是为了能被 node --test 直接跑，不依赖 electron。
 */

export function assertHashPath(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('文件路径无效')
  }
  const path = input.trim()
  if (!isAbsolute(path)) {
    throw new Error('文件路径无效')
  }
  return path
}

export async function hashFile(input: unknown): Promise<FileHashResult> {
  const path = assertHashPath(input)
  let info
  try {
    info = await stat(path)
  } catch {
    throw new Error('文件不存在，可能已被移动或删除，可重建索引后再试')
  }
  if (!info.isFile()) {
    throw new Error('只能对文件计算哈希')
  }

  const sha = createHash('sha256')
  const md5 = createHash('md5')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk: string | Buffer) => {
      sha.update(chunk)
      md5.update(chunk)
    })
    stream.on('error', () => {
      reject(new Error('读取文件失败，可能没有权限或文件正被占用'))
    })
    stream.on('end', () => resolve())
  })

  return {
    path,
    size: info.size,
    sha256: sha.digest('hex'),
    md5: md5.digest('hex')
  }
}
