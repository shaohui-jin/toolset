/**
 * 日志查看的纯函数：拆行、识别级别、关键词 / 正则过滤、取最后 N 行。
 *
 * 级别只做分类，由界面按 class 着色；过滤在整份日志上做，显示只留最后 limit 条，
 * 与 tail 的习惯一致（越新的行越靠后）。
 */

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'plain'

export interface LogLine {
  /** 从 1 开始的行号（按原始日志算，过滤后不变）。 */
  no: number
  text: string
  level: LogLevel
}

const ERROR_RE = /\b(?:ERROR|FATAL|CRITICAL|PANIC)\b|错误|异常|失败/i
const WARN_RE = /\b(?:WARN|WARNING)\b|警告/i
const INFO_RE = /\bINFO\b/i
const DEBUG_RE = /\b(?:DEBUG|TRACE|VERBOSE)\b/i

/** 行首级别前缀（可带括号与分隔符）；词表与行内分类保持一致。 */
const LEVEL_START_RE =
  /^[([]?\s*(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL|PANIC|VERBOSE)[\])]?[:|\-\s]/i

const LEVEL_BY_WORD: Record<string, LogLevel> = {
  ERROR: 'error',
  FATAL: 'error',
  CRITICAL: 'error',
  PANIC: 'error',
  WARN: 'warn',
  WARNING: 'warn',
  INFO: 'info',
  DEBUG: 'debug',
  TRACE: 'debug',
  VERBOSE: 'debug'
}

export function classifyLogLine(text: string): LogLevel {
  if (ERROR_RE.test(text)) return 'error'
  if (WARN_RE.test(text)) return 'warn'
  if (INFO_RE.test(text)) return 'info'
  if (DEBUG_RE.test(text)) return 'debug'
  return 'plain'
}

/** 行首是日志级别前缀时返回对应级别，否则 null；给 data-viewer 的日志内容探测复用。 */
export function levelAtLineStart(text: string): LogLevel | null {
  const match = LEVEL_START_RE.exec(text)
  if (!match) return null
  return LEVEL_BY_WORD[match[1]!.toUpperCase()] ?? null
}

/** 拆行：统一换行符、去掉末尾换行产生的那一条空行、逐行附行号与级别。 */
export function parseLogLines(content: string): LogLine[] {
  if (!content) return []
  const rawLines = content.replace(/\r\n?/g, '\n').split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  return rawLines.map((text, index) => ({
    no: index + 1,
    text,
    level: classifyLogLine(text)
  }))
}

export function logLevelCounts(lines: LogLine[]): Record<LogLevel, number> {
  const counts: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0, plain: 0 }
  for (const line of lines) counts[line.level] += 1
  return counts
}

export interface LogViewResult {
  /** 最终显示的行：过滤后最后 limit 条。 */
  rows: LogLine[]
  /** 过滤后的总行数。 */
  matched: number
  /** 原始总行数。 */
  total: number
  /** 匹配行数超过显示上限被截断。 */
  truncated: boolean
  /** 正则无效时的中文提示；非 null 时 rows 为空。 */
  error: string | null
}

/**
 * 过滤并截取显示行。
 *
 * 普通关键词忽略大小写；正则按用户原样解释（不带标志位）。无查询词时不过滤。
 */
export function buildLogView(
  lines: LogLine[],
  query: string,
  regex: boolean,
  limit: number
): LogViewResult {
  const q = query.trim()
  let matched: LogLine[] = lines
  if (q) {
    if (regex) {
      let re: RegExp
      try {
        re = new RegExp(q)
      } catch (error) {
        return {
          rows: [],
          matched: 0,
          total: lines.length,
          truncated: false,
          error: `正则表达式无效：${error instanceof Error ? error.message : String(error)}`
        }
      }
      matched = lines.filter((line) => re.test(line.text))
    } else {
      const needle = q.toLowerCase()
      matched = lines.filter((line) => line.text.toLowerCase().includes(needle))
    }
  }
  const cap = Math.max(1, Math.floor(limit))
  const rows = matched.length > cap ? matched.slice(matched.length - cap) : matched
  return {
    rows,
    matched: matched.length,
    total: lines.length,
    truncated: matched.length > rows.length,
    error: null
  }
}
