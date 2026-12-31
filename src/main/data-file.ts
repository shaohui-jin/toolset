import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { dialog } from 'electron'
import type { DataFileContent } from '../shared/contract'
import { MAX_DATA_FILE_BYTES, decodeDataBytes } from '../shared/data-viewer.ts'

/**
 * JSON / CSV 查看器的文件读取。
 *
 * 只读：选文件 → 校验大小 → 读字节 → 按 BOM / UTF-8 / GBK 解码。
 * 解析与渲染都在渲染进程，这里不解析内容。
 */

/** 大 CSV / TSV 不整份读入：标记为 paged，由 csv-pager 按页读取。 */
function isCsvName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.csv') || lower.endsWith('.tsv')
}

export async function readDataFile(filePath: string): Promise<DataFileContent> {
  const target = typeof filePath === 'string' ? filePath.trim() : ''
  if (!target) throw new Error('缺少文件路径')
  const info = await stat(target)
  if (!info.isFile()) throw new Error('选中的不是文件')
  if (info.size > MAX_DATA_FILE_BYTES) {
    const name = basename(target)
    if (isCsvName(name)) {
      return { path: target, name, size: info.size, content: '', encoding: '', paged: true }
    }
    throw new Error(
      `文件超过 ${Math.round(MAX_DATA_FILE_BYTES / 1024 / 1024)} MB，暂不打开；可用文件编辑器查看`
    )
  }
  const buffer = await readFile(target)
  const { text, encoding } = decodeDataBytes(buffer)
  return {
    path: target,
    name: basename(target),
    size: info.size,
    content: text,
    encoding
  }
}

export async function pickDataFile(): Promise<DataFileContent | null> {
  const result = await dialog.showOpenDialog({
    title: '打开 JSON / CSV / XML / Markdown / 日志文件',
    properties: ['openFile'],
    filters: [
      {
        name: '数据与文本文件',
        extensions: ['json', 'csv', 'tsv', 'xml', 'xsd', 'md', 'markdown', 'log', 'txt']
      },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return readDataFile(result.filePaths[0]!)
}

export async function pickXsdFile(): Promise<DataFileContent | null> {
  const result = await dialog.showOpenDialog({
    title: '选择 XSD 文件',
    properties: ['openFile'],
    filters: [
      { name: 'XML Schema', extensions: ['xsd'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return readDataFile(result.filePaths[0]!)
}

export async function pickSchemaFile(): Promise<DataFileContent | null> {
  const result = await dialog.showOpenDialog({
    title: '选择 JSON Schema 文件',
    properties: ['openFile'],
    filters: [
      { name: 'JSON Schema', extensions: ['json'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return readDataFile(result.filePaths[0]!)
}
