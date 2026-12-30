/**
 * 屏幕录制的纯函数：来源类型判断、默认文件名与文件名清洗。
 * 不依赖 electron 与 DOM，主进程与单测共用。
 */

export function sourceKindOf(id: string): 'screen' | 'window' {
  return id.startsWith('screen:') ? 'screen' : 'window'
}

/** 默认文件名：录屏-YYYYMMDD-HHmmss.webm（本地时间）。 */
export function defaultRecordingName(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `录屏-${stamp}.webm`
}

/** 清洗建议文件名：Windows 非法字符与路径分隔符换成下划线，并保证 .webm 后缀。 */
export function sanitizeRecordingName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.+$/, '')
  if (!cleaned) return '录屏.webm'
  return /\.webm$/i.test(cleaned) ? cleaned : `${cleaned}.webm`
}
