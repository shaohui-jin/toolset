import { app, clipboard, ClipboardItem, nativeImage } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ClipItem } from '../shared/contract'
import { looksSensitive } from './clipboard-filter'
import { normalizeClipboardText } from './clipboard-encoding'
import { looksUnreadable, shouldIgnoreOwner } from './clipboard-owner'
import { readClipboardOwner } from './clipboard-owner-io'

/**
 * 剪贴板历史。
 *
 * Electron 没有「剪贴板变了」这种事件，只能轮询。500ms 是实测的平衡点：
 * 更快没意义（人不会半秒内连复制两次），更慢会漏掉快速连续复制。
 *
 * 四条硬约束：
 *   1. 敏感内容不记录。密码、私钥、Token 记进历史比不记录更糟。
 *   2. 连续相同内容不重复记。很多程序会反复写同样的剪贴板内容。
 *   3. 图片存成文件，不塞进 json。一条 4MB 的截图能把整个历史文件撑爆。
 *   4. 上限 200 条，超了从最旧的非置顶项开始丢。
 */

const MAX_ITEMS = 200
const POLL_MS = 500
/** 文本超过这个长度只存摘要，避免一条巨长的日志把文件撑大。 */
const MAX_TEXT = 20000

export interface ClipStore {
  read: () => Promise<ClipItem[]>
  write: (items: ClipItem[]) => Promise<void>
  /** 图片目录，存 <hash>.png。 */
  imageDir: () => string
}

let store: ClipStore | null = null
let items: ClipItem[] = []
let paused = false
let timer: NodeJS.Timeout | null = null
/**
 * 是否有一轮 poll 正在跑。
 *
 * 防重入用。poll 里有 await（查所有者要 200–400ms），
 * 而 setInterval 每 500ms 就起一次新的 —— 不加这个的话，
 * 上一次还挂在 await 上，下一次已经从头跑起来，多个 poll 并发地
 * 走到「记指纹」之前，同一段内容就会被记好几遍。
 */
let polling = false
/**
 * 调度链的代号。start() 每次自增，旧链看到代号变了就停。
 * 热重载或测试里重复调用 start() 时，靠它断掉上一轮的循环。
 */
let generation = 0
/**
 * 上一次记过的内容指纹。
 *
 * 这里存的是**修复编码之后**的文本指纹，不是剪贴板里的原始字节。
 *
 * 为什么不用原始字节：同一段内容可能以两种形态出现在剪贴板里 ——
 * 「拖图片到这里追加」和它的 GBK 误解形态。用原始字节算指纹的话，
 * 两者交替写入时每次都算「内容变了」，同一句话会被记几十遍。
 * 用修复后的文本算，两种形态归一，去重才真正生效。
 */
let lastFingerprint = ''
let onChanged: (() => void) | null = null
/**
 * 复制后快捷提示的钩子与去重指纹。
 *
 * 和剪贴板历史各算各的：JWT 命中敏感规则、不进历史，
 * 但仍要能触发「解码 JWT」提示；反过来普通文本识别不上时也不打扰。
 * 指纹用修复编码后的文本，避免同一个乱码形态反复触发。
 */
let onCopyText: ((text: string) => void) | null = null
let lastCopyFp = ''

export function useClipStore(next: ClipStore): void {
  store = next
}

export function isPaused(): boolean {
  return paused
}

export function list(): ClipItem[] {
  return items
}

/* ---------- 敏感内容判定 ---------- */

/**
 * 判定逻辑在 clipboard-filter.ts 里，单独一个文件是为了能被 node 直接测。
 * 这里转出去，调用方不用关心它在哪个文件。
 */
export { looksSensitive }

/* ---------- 持久化 ---------- */

function imageDir(): string {
  if (store) return store.imageDir()
  return join(app.getPath('userData'), 'clipboard-img')
}

async function readSaved(): Promise<ClipItem[]> {
  if (store) {
    try {
      return await store.read()
    } catch {
      return []
    }
  }
  return []
}

async function save(next: ClipItem[]): Promise<void> {
  items = next
  if (store) {
    try {
      await store.write(next)
    } catch {
      // 存不下不影响这次会话，内存里还有。
    }
  }
}

/* ---------- 轮询 ---------- */

function fingerprint(text: string, imageHash: string): string {
  return createHash('sha1')
    .update(text || imageHash)
    .digest('hex')
}

/** 记下「这个内容已经见过了」。传的是修复编码之后的文本。 */
function markSeen(text: string, imageHash = ''): void {
  lastFingerprint = fingerprint(text, imageHash)
}

/**
 * 启动时把当前剪贴板内容当成「已经见过」。
 *
 * 不这么做的话，应用一启动就会把上次复制的东西再记一遍，
 * 每次开机都多出一条重复记录。
 */
function copyTextOf(raw: string): string {
  return normalizeClipboardText(raw) ?? raw
}

function copyFpOf(raw: string): string {
  return fingerprint(copyTextOf(raw), '')
}

/**
 * 通知复制提示钩子。必须在敏感判定之前调用：JWT 属于敏感内容，
 * 不能记历史，但用户复制 JWT 时恰恰需要「解码」入口。
 */
function notifyCopyHint(raw: string): void {
  if (!onCopyText) return
  const fp = copyFpOf(raw)
  if (fp === lastCopyFp) return
  lastCopyFp = fp
  onCopyText(copyTextOf(raw))
}

async function seedFingerprint(): Promise<void> {
  try {
    const text = await clipboard.readText()
    if (text) {
      markSeen(text.slice(0, MAX_TEXT))
      // 启动时剪贴板里原有的内容不触发提示，当成「已经见过」。
      lastCopyFp = copyFpOf(text.slice(0, MAX_TEXT))
      return
    }
    const image = await readImageFromClipboard()
    if (image) markSeen('', image.hash)
  } catch {
    // 读不到就让它记第一条，不影响功能。
  }
}

/**
 * 轮询一次剪贴板。
 *
 * 整条管线按固定顺序走，每一步只有一个职责：
 *
 *   1. 防重入        —— 上一次没跑完就跳过这一轮
 *   2. 读内容        —— 文本优先，没有文本才看图片
 *   3. 敏感判定      —— 必须在编码修复之前（见下方注释）
 *   4. 编码修复      —— GBK 误解的乱码还原成正确文本
 *   5. 去重          —— 用**修复后**的内容判，两种形态归一
 *   6. 来源判定      —— 命令行工具写的、读不懂的，丢掉
 *   7. 落盘          —— 记指纹 + 入库
 *
 * 第 1 步是关键。之前没有它：`poll` 里查所有者要 200–400ms，
 * 而 `setInterval` 每 500ms 就起一次新的 —— 上一次还挂在 await 上，
 * 下一次已经从头跑起来。多个 poll 并发地走到「记指纹」之前，
 * 于是同一段内容被记好几遍。历史里那些重复就是这么来的。
 */
async function poll(): Promise<void> {
  if (paused) return
  // 上一次还没跑完就跳过。宁可晚 500ms 看到内容，也不要并发重复记录。
  if (polling) return
  polling = true
  try {
    await pollOnce()
  } finally {
    polling = false
  }
}

async function pollOnce(): Promise<void> {
  let text = ''
  try {
    text = await clipboard.readText()
  } catch {
    // 剪贴板偶尔会被别的程序占住读不到，跳过这一轮。
    return
  }

  // 有文本时优先按文本处理：很多程序同时写 text 和 image，
  // 文本那份才是用户真正复制的东西。
  if (text) {
    const sliced = text.slice(0, MAX_TEXT)
    // 提示钩子放在 handleText 之前：JWT 会被敏感判定拦下不进历史，但提示仍要弹。
    notifyCopyHint(sliced)
    await handleText(sliced)
    return
  }

  await handleImage()
}

async function handleText(raw: string): Promise<void> {
  /*
   * 敏感判定必须在编码修复之前。
   *
   * 顺序反过来的话，一段被误解的凭据可能先被「修复」成可读文本，
   * 就绕过了过滤 —— 那是把密码记进历史，比乱码严重得多。
   */
  if (looksSensitive(raw)) return

  /*
   * 编码修复：GBK 字节被当成 UTF-16 读的乱码还原回正确文本。
   * 返回 null 表示「确实是乱码但还原不出来」，这种不记。
   */
  const normalized = normalizeClipboardText(raw)
  if (normalized === null) {
    markSeen(raw)
    return
  }

  /*
   * 去重用修复后的文本。
   *
   * 同一段内容可能以两种形态出现在剪贴板里（正常 UTF-8 和它的 GBK
   * 误解形态）。指纹算修复后的文本，两者归一，交替写入也只记一条。
   * 算原始字节的话每次交替都算「变了」，同一句话会被记几十遍。
   */
  const fp = fingerprint(normalized, '')
  if (fp === lastFingerprint) return

  /*
   * 来源判定：只在内容可疑时才查。
   *
   * 这里踩过一个坑：如果对所有文本都查所有者，就会形成死循环 ——
   * 查所有者要起 PowerShell，而 PowerShell 启动会短暂改动剪贴板，
   * 于是下一轮又看到「内容变了」，又记一条，又查一次……
   * 实测一次测试能滚出近 200 条。
   *
   * 所以只在内容本身就可疑（读不懂）时才查一次。正常内容直接放行，
   * 不为它起进程。`clip.exe` 那种拿不到所有者的场景由内容判据兜底。
   */
  const suspicious = looksUnreadable(normalized)
  const rejected = suspicious && shouldIgnoreOwner(await readClipboardOwner())

  // 指纹在这里就记下，被拒的也记：不然下一轮又判成「内容变了」，
  // 会为了同一条内容反复查所有者。
  markSeen(normalized)
  if (rejected) return

  const next = [
    {
      id: randomUUID(),
      kind: 'text' as const,
      text: normalized,
      thumb: '',
      at: Date.now(),
      pinned: false
    },
    ...items
  ]
  await trim(next)
  onChanged?.()
}

async function handleImage(): Promise<void> {
  const image = await readImageFromClipboard()
  if (!image) return

  const { hash, png } = image
  if (fingerprint('', hash) === lastFingerprint) return
  markSeen('', hash)

  const dir = imageDir()
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${hash}.png`), png)
  } catch {
    // 图片存不下就只留摘要，不因为一个磁盘问题丢掉整条记录。
  }

  const next = [
    {
      id: randomUUID(),
      kind: 'image' as const,
      text: `${image.width}x${image.height}`,
      thumb: hash,
      at: Date.now(),
      pinned: false
    },
    ...items
  ]
  await trim(next)
  onChanged?.()
}

/**
 * 从剪贴板读图片。
 *
 * Electron 45 的剪贴板是 W3C 风格：`read()` 给一组 ClipboardItem，
 * 每项按 MIME 类型 `getType()` 拿 Blob。没有老的 `readImage()`。
 *
 * 小于 16x16 的直接丢弃：那多半是颜色取样或图标，记下来没意义。
 */
async function readImageFromClipboard(): Promise<{
  hash: string
  png: Buffer
  width: number
  height: number
} | null> {
  let entries: Electron.ClipboardItem[] = []
  try {
    entries = await clipboard.read()
  } catch {
    return null
  }

  for (const entry of entries) {
    const mime = entry.types.find((type) => type.startsWith('image/'))
    if (!mime) continue

    let blob: Blob
    try {
      const payload = await entry.getType(mime)
      if (!(payload instanceof Blob)) continue
      blob = payload
    } catch {
      continue
    }

    const buffer = Buffer.from(await blob.arrayBuffer())
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) continue

    const size = image.getSize()
    if (size.width < 16 || size.height < 16) return null

    // 统一转成 PNG 存盘：原格式可能是 bmp / jpeg，统一后界面直接按 png 读。
    const png = image.toPNG()
    return {
      hash: createHash('sha1').update(png).digest('hex'),
      png,
      width: size.width,
      height: size.height
    }
  }

  return null
}

/**
 * 裁剪到上限。
 *
 * 先丢最旧的非置顶项。置顶的全是用户主动留的，不该被自动清掉；
 * 如果置顶项本身就超过上限，那也认了，不再往下丢。
 */
async function trim(list: ClipItem[]): Promise<void> {
  if (list.length <= MAX_ITEMS) {
    await save(list)
    return
  }

  const keep: ClipItem[] = []
  const removed: ClipItem[] = []
  let room = MAX_ITEMS
  // 先占位置顶项
  for (const item of list) {
    if (item.pinned && room > 0) {
      keep.push(item)
      room -= 1
    }
  }
  for (const item of list) {
    if (item.pinned) continue
    if (room > 0) {
      keep.push(item)
      room -= 1
    } else {
      removed.push(item)
    }
  }

  // 顺序要还原成原来的时间序，否则置顶项会跑到最前面。
  keep.sort((a, b) => b.at - a.at)

  // 被丢掉的图片要删文件，否则目录会一直涨。
  for (const item of removed) {
    if (item.kind !== 'image' || !item.thumb) continue
    try {
      const file = join(imageDir(), `${item.thumb}.png`)
      if (existsSync(file)) unlinkSync(file)
    } catch {
      // 删不掉就算了，只是浪费点磁盘。
    }
  }

  await save(keep)
}

/* ---------- 对外接口 ---------- */

export async function start(onChange: () => void, onCopy?: (text: string) => void): Promise<void> {
  onChanged = onChange
  onCopyText = onCopy ?? null
  items = await readSaved()

  await seedFingerprint()

  if (timer) clearTimeout(timer)

  /*
   * 自调度而不是 setInterval。
   *
   * poll 里有 await，setInterval 会按固定间隔硬起新的一轮，导致并发重入。
   * 改成「跑完这一轮，再排下一轮」：间隔永远是「上一轮结束 + POLL_MS」，
   * 既不会并发，也不会漏检。
   *
   * generation 用来断掉旧链：start() 被调用多次时（热重载、测试），
   * 上一轮的闭包还在，光清 timer 挡不住它继续 schedule。
   */
  const myGeneration = ++generation
  const schedule = (): void => {
    if (myGeneration !== generation) return
    timer = setTimeout(() => {
      if (myGeneration !== generation) return
      void poll().finally(() => {
        if (myGeneration === generation) schedule()
      })
    }, POLL_MS)
  }
  schedule()
}

export function stop(): void {
  if (timer) clearTimeout(timer)
  timer = null
}

export function togglePause(): boolean {
  paused = !paused
  return paused
}

export async function remove(id: string): Promise<ClipItem[]> {
  const target = items.find((item) => item.id === id)
  const next = items.filter((item) => item.id !== id)
  if (target?.kind === 'image' && target.thumb) {
    try {
      const file = join(imageDir(), `${target.thumb}.png`)
      if (existsSync(file)) unlinkSync(file)
    } catch {
      // 同上。
    }
  }
  await save(next)
  return next
}

export async function togglePin(id: string): Promise<ClipItem[]> {
  const next = items.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item))
  await save(next)
  return next
}

/**
 * 回填到剪贴板。
 *
 * 回填后要把指纹更新成这条内容，否则下一轮轮询会把它当成
 * 「用户新复制的东西」再记一遍，历史里立刻多一条重复。
 */
export async function copyToClipboard(id: string): Promise<void> {
  const item = items.find((entry) => entry.id === id)
  if (!item) throw new Error('这条记录已经不存在了')

  if (item.kind === 'image') {
    const file = join(imageDir(), `${item.thumb}.png`)
    if (!existsSync(file)) throw new Error('图片文件已经不在了')
    const image = nativeImageFromFile(file)
    if (!image) throw new Error('图片读不出来')

    // W3C 风格：写一张图要构造 ClipboardItem，按 MIME 给 Blob。
    const blob = new Blob([readFileSync(file)], { type: 'image/png' })
    const entry = new ClipboardItem({ 'image/png': blob })
    await clipboard.write([entry])
    markSeen('', item.thumb)
    return
  }

  await clipboard.writeText(item.text)
  markSeen(item.text)
}

/** 从磁盘读图片。读不出来返回 null，由调用方决定怎么提示。 */
function nativeImageFromFile(file: string): Electron.NativeImage | null {
  try {
    const buffer = readFileSync(file)
    const image = nativeImage.createFromBuffer(buffer)
    return image.isEmpty() ? null : image
  } catch {
    return null
  }
}
