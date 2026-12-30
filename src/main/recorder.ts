import { writeFile } from 'node:fs/promises'
import { desktopCapturer, dialog } from 'electron'
import type { RecordSaveInput, RecordSaveResult, RecordSourceInfo } from '../shared/contract'
import { defaultRecordingName, sanitizeRecordingName, sourceKindOf } from '../shared/recording.ts'

/**
 * 屏幕录制的主进程侧：列可录制来源（屏幕 / 窗口）与保存 webm。
 *
 * 采集与编码在渲染进程用 getUserMedia + MediaRecorder 完成，主进程不碰视频流，
 * 只负责截缩略图给选择界面、把渲染进程给回来的字节写盘。
 */

const MAX_RECORDING_BYTES = 200 * 1024 * 1024

export async function listSources(): Promise<RecordSourceInfo[]> {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: false
  })
  const list: RecordSourceInfo[] = sources.map((source) => ({
    id: source.id,
    name: source.name,
    kind: sourceKindOf(source.id),
    thumbnail: source.thumbnail.isEmpty() ? null : source.thumbnail.toDataURL()
  }))
  // 屏幕在前、窗口在后，组内保持系统给的顺序
  return [
    ...list.filter((item) => item.kind === 'screen'),
    ...list.filter((item) => item.kind === 'window')
  ]
}

export async function save(input: RecordSaveInput): Promise<RecordSaveResult> {
  if (!input || typeof input.base64 !== 'string' || !input.base64) {
    throw new Error('没有可保存的录屏数据')
  }
  let buffer: Buffer
  try {
    buffer = Buffer.from(input.base64, 'base64')
  } catch {
    throw new Error('录屏数据无效')
  }
  if (buffer.length === 0) throw new Error('录屏数据为空')
  if (buffer.length > MAX_RECORDING_BYTES) {
    throw new Error(`录屏超过 ${Math.round(MAX_RECORDING_BYTES / 1024 / 1024)} MB，请分段录制`)
  }
  const rawName =
    typeof input.name === 'string' && input.name.trim() ? input.name : defaultRecordingName()
  const result = await dialog.showSaveDialog({
    title: '保存录屏',
    defaultPath: sanitizeRecordingName(rawName),
    filters: [{ name: 'WebM 视频', extensions: ['webm'] }]
  })
  if (result.canceled || !result.filePath) return { saved: false, path: null, size: 0 }
  await writeFile(result.filePath, buffer)
  return { saved: true, path: result.filePath, size: buffer.length }
}
