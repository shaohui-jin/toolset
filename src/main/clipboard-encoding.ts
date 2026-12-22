/**
 * 剪贴板内容的编码修复。
 *
 * 单独一个文件，不引 electron —— 这样能被 node 直接测。
 *
 * 要解决的是一个真实发生过的现象：历史里出现 `ￍￏￍﾼￆﾬﾵﾽ…` 这种条目，
 * 占四成，看着像乱码。
 *
 * 根因是 GBK 字节被当成 UTF-16LE 解读：
 *   「拖」的 GBK 编码是 CD CF 两个字节，被每两字节读成一个 UTF-16 码元后
 *   就是 U+FFCD。而 U+FF00–U+FFEF 恰好是 GBK 的私用区映射表，
 *   于是显示成方框和怪符号。
 *
 * 反过来做就能还原：取每个字符的低 8 位拼回字节，按 GBK 解码。
 *
 * 关键约束：不能用「字符落在 U+FF00–U+FFEF」单一判据 ——
 * 合法中文全角标点也在那个区间（`，` = U+FF0C、`？` = U+FF1F）。
 * 所以用双重判据：占比过半 + GBK 能解出合理文本。
 */

/** GBK 私用区映射表的区间。全角标点也在这里，所以不能单独用它判定。 */
const PUA_MIN = 0xff00
const PUA_MAX = 0xffef

/** 低于这个长度不判：两三个字符占比偶然超标说明不了什么。 */
const MIN_LENGTH = 4

/** 占比阈值。正常中文里全角标点占比远低于这个数。 */
const RATIO_THRESHOLD = 0.6

/**
 * 是不是「GBK 字节被当成 UTF-16 读」产生的乱码。
 *
 * 只做形状判断，不尝试解码 —— 解码交给 repairMisdecoded，
 * 两个判断分开是为了让调用方能区分「疑似」和「确实能还原」。
 */
export function looksMisdecoded(text: string): boolean {
  if (!text) return false
  const chars = [...text]
  if (chars.length < MIN_LENGTH) return false

  let inRange = 0
  for (const char of chars) {
    const code = char.codePointAt(0) ?? 0
    if (code >= PUA_MIN && code <= PUA_MAX) inRange++
  }
  return inRange / chars.length >= RATIO_THRESHOLD
}

/**
 * 按 GBK 还原成正确文本。还原不成立时返回 null。
 *
 * 还原不成立的三类情形：
 *   1. 字节不是合法 GBK 序列（fatal 解码会抛）
 *   2. 解出来含替换字符或私用区字符 —— 说明猜错了方向
 *   3. 解出来含控制字符 —— 纯标点堆在一起时会「成功」解成 \f\x1F 这类
 *      东西，那不是用户复制的内容，是解码巧合
 *
 * 第 3 条是测试逼出来的：`，？！` 四个全角标点的低字节恰好是合法 GBK
 * 序列，解出来是控制字符。只判前两条会把它当成「还原成功」记进历史。
 */
export function repairMisdecoded(text: string): string | null {
  if (!looksMisdecoded(text)) return null

  const bytes = Buffer.from([...text].map((char) => (char.codePointAt(0) ?? 0) & 0xff))

  let decoded: string
  try {
    // fatal: true 让非法字节序列直接抛错，而不是静默替换成 U+FFFD。
    // 静默替换会把「猜错方向」伪装成「还原成功」，那更糟。
    decoded = new TextDecoder('gbk', { fatal: true }).decode(bytes)
  } catch {
    return null
  }

  // 还原后不该还有替换字符或私用区字符：那说明原始字节并不是 GBK。
  if (/[\uFFFD\uE000-\uF8FF]/.test(decoded)) return null

  /*
   * 不该含控制字符（换行、制表符除外 —— 那是正常的多行文本）。
   * 纯标点解出 \f\x1F 这类东西，是解码巧合，不是内容。
   *
   * 用码点逐个判而不是写正则：no-control-regex 规则会拦下含控制字符的
   * 字符类，而那正是这里要检查的东西。
   */
  for (const char of decoded) {
    const code = char.codePointAt(0) ?? 0
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    if (code < 0x20 || code === 0x7f) return null
  }

  return decoded
}

/**
 * 一步到位：疑似乱码就还原，否则原样返回。
 *
 * 返回 null 表示「这确实是乱码，但还原不出来」——调用方应当丢弃这条记录，
 * 而不是把读不懂的字节记进历史。
 */
export function normalizeClipboardText(text: string): string | null {
  if (!looksMisdecoded(text)) return text
  return repairMisdecoded(text)
}
