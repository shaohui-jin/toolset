/**
 * hosts 文件的解析与合成。
 *
 * 单独成一个文件，不 import electron：这样 `node --test` 能直接跑。
 * hosts.ts 负责提权与读写，这里只处理字符串。
 *
 * 硬约束：只动自己那一段托管块，块外内容一个字都不碰。
 * hosts 是系统级文件，用户可能在里面写过内网映射或别的工具的屏蔽规则，
 * 覆盖它等于破坏用户环境。
 */

export const BEGIN = '# >>> toolset managed >>>'
export const END = '# <<< toolset managed <<<'

/** 合法条目：IP 后面跟一个或多个域名。 */
const ENTRY = /^(\d{1,3}\.){3}\d{1,3}(\s+[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?)+$/

export interface SplitResult {
  managed: string[]
  others: string[]
  found: boolean
  /** 块前有几行块外内容（去空行后）。文件没有块时为 -1。 */
  before: number
}

/**
 * 把 hosts 拆成「托管块内容」与「块外原始内容」。缺失块时后者就是全文。
 *
 * 会先剥掉 BOM：Windows 自带的 hosts 文件开头有 UTF-8 BOM，
 * 不剥的话第一行带着 \uFEFF，既影响显示，也可能让标记行匹配不上。
 */
export function split(raw: string): SplitResult {
  const text = raw.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const begin = lines.findIndex((line) => line.trim() === BEGIN)
  const end = lines.findIndex((line) => line.trim() === END)
  if (begin === -1 || end === -1 || end < begin) {
    return { managed: [], others: lines, found: false, before: -1 }
  }
  return {
    managed: lines
      .slice(begin + 1, end)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#')),
    others: [...lines.slice(0, begin), ...lines.slice(end + 1)],
    found: true,
    /*
     * 块前内容在原文件里的行数（去掉空行后）。
     * 界面要把托管块插回原位才能画出整份文件，只靠 others 拼不回去。
     */
    before: lines.slice(0, begin).filter((line) => line.trim() !== '').length
  }
}

/**
 * 用托管块替换，保留块外内容。原文件没有块时把块追加到末尾。
 *
 * BOM 要原样保留：split 剥掉它是为了解析，不是要改文件。
 * 顺手补回去，避免「只应用一次方案，文件头就变了」这种意外改动。
 */
export function compose(raw: string, entries: string[]): string {
  const hasBom = raw.startsWith('\uFEFF')
  const text = hasBom ? raw.slice(1) : raw
  const { others } = split(text)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const head = others.join(eol).replace(/[\r\n]+$/, '')
  const block = [BEGIN, ...entries, END].join(eol)
  const body = head ? `${head}${eol}${eol}${block}` : block
  return `${hasBom ? '\uFEFF' : ''}${body}${eol}`
}

/** 校验并规整条目。不合法时直接抛，把原因说清楚。 */
export function validateEntries(entries: unknown): string[] {
  if (!Array.isArray(entries)) throw new Error('条目必须是字符串数组')
  const result: string[] = []
  /*
   * 去重。
   *
   * hosts 里同一行写三遍毫无意义（解析结果一样），但用户复制粘贴或
   * 反复保存时很容易攒出重复行。这里按「规整后的整行」去重，
   * 保留第一次出现的位置 —— 顺序是用户写的，不该被打乱。
   */
  const seen = new Set<string>()
  for (const item of entries) {
    if (typeof item !== 'string') throw new Error('条目必须是字符串')
    const line = item.trim()
    if (!line) continue
    if (!ENTRY.test(line)) {
      throw new Error(`这一行不合法：${line}。格式应为「IP 域名」，例如 127.0.0.1 api.test.com`)
    }
    const normalized = line.replace(/\s+/g, ' ')
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}
