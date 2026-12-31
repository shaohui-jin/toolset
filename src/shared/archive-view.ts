/**
 * 压缩包条目提取后的去向判断（纯函数）。
 *
 * 图片送图片页预览；已知的二进制格式只给出临时文件路径；
 * 其余按文本送数据查看（JSON / CSV / XML / Markdown / 日志 / 配置文本）。
 */

export type ArchiveViewKind = 'image' | 'text' | 'binary'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])

const BINARY_EXTENSIONS = new Set([
  // 可执行与对象文件
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'class',
  'o',
  'a',
  'obj',
  'lib',
  'pdb',
  'pyc',
  'node',
  'wasm',
  // 压缩包
  'zip',
  'gz',
  'tgz',
  'tar',
  '7z',
  'rar',
  'jar',
  'war',
  'ear',
  'bz2',
  'xz',
  // 字体与图标
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'ico',
  // 音视频
  'mp3',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'wav',
  'flac',
  'ogg',
  'webm',
  // 文档
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  // 数据库 / 数据文件
  'db',
  'sqlite',
  'sqlite3',
  'dat'
])

/** 取条目路径的扩展名（小写、不含点）；无扩展名或隐藏文件返回空串。 */
export function archiveEntryExtension(innerPath: string): string {
  const name = innerPath.replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

/** 压缩包条目提取后能直接送哪里看。 */
export function archiveViewKind(innerPath: string): ArchiveViewKind {
  const ext = archiveEntryExtension(innerPath)
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (BINARY_EXTENSIONS.has(ext)) return 'binary'
  return 'text'
}
