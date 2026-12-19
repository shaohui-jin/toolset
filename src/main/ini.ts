/**
 * ini / npmrc / gitconfig 的逐行改写。
 *
 * npm 源与代理都要改 `~/.npmrc` 里的若干行，规则完全一样：
 * 只动指定的那个键，其余行逐字保留。抽出来是为了避免两份实现慢慢跑偏 ——
 * 其中「末尾空串要清掉再补一个换行」这条是实测踩出来的，漏一次就会让
 * 每次切换都多长一个空行。
 *
 * 纯函数，不碰文件系统，可被普通 node 测试。
 */

/** 从文本里取一个键的值。没有时返回 null，不猜默认值。 */
export function readIniKey(text: string, key: string): string | null {
  const pattern = new RegExp(`^\\s*${escape(key)}\\s*=\\s*(.*?)\\s*$`)
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(pattern)
    if (match) return match[1] ?? null
  }
  return null
}

/**
 * 把某个键换成目标值，其他行原样保留。
 *
 * - 没有这个键时追加到末尾
 * - 有多个同名键时只改第一处（与 npm 自身的读取行为一致：先出现的生效）
 * - `value` 为空串表示删掉这一行（直连场景）
 */
export function writeIniKey(text: string, key: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const pattern = new RegExp(`^\\s*${escape(key)}\\s*=`)
  let replaced = false

  const next: string[] = []
  for (const line of lines) {
    if (!replaced && pattern.test(line)) {
      replaced = true
      // 空值等于删掉这一行：留个 `proxy=` 反而会让某些工具当成空代理。
      if (value !== '') next.push(`${key}=${value}`)
      continue
    }
    next.push(line)
  }

  /*
   * 先清掉末尾的空串，再决定要不要追加。
   * 原文本以换行结尾时 split 会多出一个 ''，不先去掉的话
   * 「追加新键」会在中间夹一个空行（幂等测试与追加测试都卡在这里）。
   */
  while (next.length > 0 && next[next.length - 1] === '') next.pop()
  if (!replaced && value !== '') next.push(`${key}=${value}`)

  return next.length === 0 ? '' : `${next.join(eol)}${eol}`
}

/** 正则里的特殊字符要转义：键名里可能出现 `.`（如 `http.proxy`）。 */
function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * gitconfig 段落读写。
 *
 * git 的配置是 ini 变体，但 `[section "sub"]` 这种带引号的段名让通用行匹配不可靠。
 * 这里只做代理需要的两件事：读 `[http] proxy` 与写/删它。
 * 不解析整份文件，也不重排 —— 用户的别名、include 之类必须原样保留。
 */
export function readGitProxy(text: string, section: string, key: string): string | null {
  let current = ''
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    const header = trimmed.match(/^\[\s*([^\]\s"]+)(?:\s+"([^"]*)")?\s*\]$/)
    if (header) {
      current = header[2] ? `${header[1]}.${header[2]}` : header[1]!
      continue
    }
    if (current.toLowerCase() !== section.toLowerCase()) continue
    const match = trimmed.match(new RegExp(`^${escape(key)}\\s*=\\s*(.*)$`, 'i'))
    if (match) return match[1]?.trim() ?? null
  }
  return null
}

/**
 * 写入或删除某个段落下的键。
 *
 * 段落不存在时在末尾新建。键存在时原地替换；值为空串时删掉这一行，
 * 段落空了就一起删掉 —— 留一个空的 `[http]` 段虽然无害，但看着脏。
 */
export function writeGitKey(text: string, section: string, key: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  const headerPattern = new RegExp(
    `^\\[\\s*${escape(section.split('.')[0]!)}(?:\\s+"${escape(section.split('.')[1] ?? '')}")?\\s*\\]$`,
    'i'
  )

  let start = -1
  let end = -1
  for (let i = 0; i < lines.length; i++) {
    if (!headerPattern.test(lines[i]!.trim())) continue
    start = i
    end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*\[/.test(lines[j]!)) {
        end = j
        break
      }
    }
    break
  }

  if (start < 0) {
    if (value === '') return lines.length === 0 ? '' : `${lines.join(eol)}${eol}`
    lines.push(`[${section}]`, `\t${key} = ${value}`)
    return `${lines.join(eol)}${eol}`
  }

  const keyPattern = new RegExp(`^\\s*${escape(key)}\\s*=`, 'i')
  const body = lines.slice(start + 1, end)
  const index = body.findIndex((line) => keyPattern.test(line))

  if (index >= 0) {
    if (value === '') body.splice(index, 1)
    else body[index] = `\t${key} = ${value}`
  } else if (value !== '') {
    body.push(`\t${key} = ${value}`)
  }

  // 段里什么都不剩了就连段头一起删掉。
  const meaningful = body.filter((line) => line.trim() !== '')
  const rebuilt =
    meaningful.length === 0 ? lines.slice(0, start) : [...lines.slice(0, start + 1), ...body]

  const rest = lines.slice(end)
  const all = [...rebuilt, ...rest]
  while (all.length > 0 && all[all.length - 1] === '') all.pop()
  return all.length === 0 ? '' : `${all.join(eol)}${eol}`
}
