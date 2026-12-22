/**
 * ~/.npmrc 里 registry 那一行的读写。纯函数，可单测。
 *
 * 和 ini.ts 分开而不是塞进去：ini.ts 是通用的键值改写，这里是「npm 源」
 * 这一项的语义（空值 = 清空那一行，不是留一个空源）。
 *
 * 抽成独立模块的另一个原因是能直接跑 node --test：
 * registry.ts 依赖 proxy.ts（备份、IO），从测试里拉那一整条链太重。
 */
import { readIniKey, writeIniKey } from './ini.ts'

/** 从 npmrc 文本里取 registry。没有配置时返回 null，不猜默认源。 */
export function readRegistry(text: string): string | null {
  const value = readIniKey(text, 'registry')
  return value === null || value === '' ? null : value
}

/**
 * 把 npmrc 里的 registry 换成目标值，其他行原样保留。
 *
 * 没有 registry 行时追加到末尾；有多个时只改第一处。
 * `url` 为空串表示清空 —— 删掉那一行，而不是留一个 `registry=`。
 * 留空值的话 npm 会把它当成空源，报错比不配置更难查。
 */
export function writeRegistry(text: string, url: string): string {
  // 规则和 writeIniKey 完全一致：只动第一个匹配行，空值删行，其余逐字保留。
  return writeIniKey(text, 'registry', url.trim())
}
