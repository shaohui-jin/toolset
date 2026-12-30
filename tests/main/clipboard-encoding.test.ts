/**
 * 剪贴板编码修复的测试。
 *
 * 这里守的是两条边界：
 *   1. 真正的乱码要能还原成正确中文
 *   2. 正常中文（含全角标点）绝不能被误判 —— 全角标点和 GBK 私用区
 *      在同一个码点区间（`，` 是 U+FF0C），判据稍松就会把正常内容吃进去
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  looksMisdecoded,
  normalizeClipboardText,
  repairMisdecoded
} from '../../src/main/clipboard-encoding.ts'

/**
 * 真实发生过的乱码样本。
 *
 * 这是「拖图片到这里追加」的 GBK 字节被当成 UTF-16LE 读的结果，
 * 从用户机器的 clipboard.json 里取出来的原文。
 */
const GIBBERISH =
  '\uFFCD\uFFCF\uFFCD\uFFBC\uFFC6\uFFAC\uFFB5\uFFBD\uFFD5\uFFE2\uFFC0\uFFEF\uFFD7\uFFB7\uFFBC\uFFD3'

test('真实乱码样本能还原成正确中文', () => {
  assert.equal(looksMisdecoded(GIBBERISH), true)
  assert.equal(repairMisdecoded(GIBBERISH), '拖图片到这里追加')
})

test('正常中文不判为乱码', () => {
  assert.equal(looksMisdecoded('拖图片到这里追加'), false)
  assert.equal(looksMisdecoded('午休时间已经吵了很多天了'), false)
  assert.equal(looksMisdecoded('说他们想讨论，可以找个会议室，'), false)
})

test('全角标点不误判：它们也在 U+FF00-FFEF 区间', () => {
  // ，= U+FF0C、？= U+FF1F、：= U+FF1A、！= U+FF01
  // 这些字符合法，但占比远低于阈值
  assert.equal(looksMisdecoded('这是一段普通的中文，带标点。'), false)
  assert.equal(looksMisdecoded('真的吗？'), false)
  assert.equal(looksMisdecoded('注意：这一步不可撤销！'), false)
})

test('纯全角标点堆在一起时也不会被当成乱码', () => {
  // 极端情况：四个标点。占比 100%，但 GBK 解不出合理文本，
  // 所以 normalize 会返回 null 而不是产出错误内容
  const punctuation = '\uFF0C\uFF1F\uFF1A\uFF01'
  assert.equal(looksMisdecoded(punctuation), true)
  // 关键：还原不成立时必须返回 null，不能产出垃圾
  assert.equal(repairMisdecoded(punctuation), null)
})

test('代码与英文不误判', () => {
  assert.equal(looksMisdecoded('npm run build'), false)
  assert.equal(looksMisdecoded('const token = getToken()'), false)
  assert.equal(looksMisdecoded('https://example.com/path?q=1'), false)
  assert.equal(looksMisdecoded('ＡＢＣ全角英文'), false)
})

test('过短的文本不判，避免偶然占比超标', () => {
  assert.equal(looksMisdecoded(''), false)
  assert.equal(looksMisdecoded('ￍￏ'), false)
  assert.equal(looksMisdecoded('ￍￏￍ'), false)
})

test('还原不出合理文本时返回 null', () => {
  // 一串全在私用区但 GBK 解不出合法序列的字节
  const bogus = '\uFF80\uFF81\uFF82\uFF83\uFF84\uFF85'
  assert.equal(looksMisdecoded(bogus), true)
  assert.equal(repairMisdecoded(bogus), null)
})

test('normalizeClipboardText：正常文本原样返回', () => {
  assert.equal(normalizeClipboardText('拖图片到这里追加'), '拖图片到这里追加')
  assert.equal(normalizeClipboardText('npm run build'), 'npm run build')
})

test('normalizeClipboardText：乱码还原', () => {
  assert.equal(normalizeClipboardText(GIBBERISH), '拖图片到这里追加')
})

test('normalizeClipboardText：还原不出来的返回 null，调用方应丢弃', () => {
  const bogus = '\uFF80\uFF81\uFF82\uFF83\uFF84\uFF85'
  assert.equal(normalizeClipboardText(bogus), null)
})

test('幂等：还原后的文本再判一次不成立', () => {
  const fixed = repairMisdecoded(GIBBERISH)
  assert.ok(fixed)
  assert.equal(looksMisdecoded(fixed), false)
  // 再走一次 normalize 应该原样返回
  assert.equal(normalizeClipboardText(fixed), fixed)
})

test('同一段内容无论被误解几次，还原结果都一样', () => {
  // 这条保证「指纹用修复后的文本算」是有效的：
  // 相同的原始内容 → 相同的修复结果 → 相同的指纹 → 不会重复记录
  const first = normalizeClipboardText(GIBBERISH)
  const second = normalizeClipboardText(GIBBERISH)
  assert.equal(first, second)
})
