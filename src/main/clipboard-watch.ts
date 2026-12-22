import { app, clipboard, ClipboardItem, nativeImage } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ClipItem } from '../shared/contract'
import { looksSensitive } from './clipboard-filter'
import { normalizeClipboardText } from './clipboard-encoding'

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
/** 上一次看到的剪贴板内容指纹，用来判断是否变化。 */
let lastFingerprint = ''
let onChanged: (() => void) | null = null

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

/**
 * 启动时把当前剪贴板内容当成「已经见过」。
 *
 * 不这么做的话，应用一启动就会把上次复制的东西再记一遍，
 * 每次开机都多出一条重复记录。
 */
async function seedFingerprint(): Promise<void> {
  try {
    const text = await clipboard.readText()
    if (text) {
      lastFingerprint = fingerprint(text.slice(0, MAX_TEXT), '')
      return
    }
    const image = await readImageFromClipboard()
    if (image) lastFingerprint = fingerprint('', image.hash)
  } catch {
    // 读不到就让它记第一条，不影响功能。
  }
}

async function poll(): Promise<void> {
  if (paused) return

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
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT)

    /*
     * 敏感判定必须在编码修复之前。
     *
     * 顺序反过来的话，一段被误解的凭据可能先被「修复」成可读文本，
     * 就绕过了下面的过滤 —— 那是把密码记进历史，比乱码严重得多。
     */
    if (looksSensitive(text)) return

    /*
     * 修 GBK 被当成 UTF-16 读的乱码。
     *
     * 返回 null 表示「确实是乱码，但还原不出来」—— 这种读不懂的字节
     * 记进历史只会让人以为工具坏了，直接丢。
     */
    const normalized = normalizeClipboardText(text)
    if (normalized === null) return
    text = normalized

    /*
     * 指纹用修复后的文本算。
     *
     * 用原始文本的话，同一段内容每次被误解都会算出一个新指纹，
     * 于是历史里反复出现同一条 —— 这正是之前看到「拖图片到这里追加」
     * 和乱码交替出现的原因。
     */
    const fp = fingerprint(text, '')
    if (fp === lastFingerprint) return
    lastFingerprint = fp

    const next = [
      { id: randomUUID(), kind: 'text' as const, text, thumb: '', at: Date.now(), pinned: false },
      ...items
    ]
    await trim(next)
    onChanged?.()
    return
  }

  // 没有文本时看图片。
  const image = await readImageFromClipboard()
  if (!image) return

  const { hash, png } = image
  const fp = fingerprint('', hash)
  if (fp === lastFingerprint) return
  lastFingerprint = fp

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

export async function start(onChange: () => void): Promise<void> {
  onChanged = onChange
  items = await readSaved()

  await seedFingerprint()

  if (timer) clearInterval(timer)
  timer = setInterval(() => {
    void poll()
  }, POLL_MS)
}

export function stop(): void {
  if (timer) clearInterval(timer)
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
    lastFingerprint = fingerprint('', item.thumb)
    return
  }

  await clipboard.writeText(item.text)
  lastFingerprint = fingerprint(item.text, '')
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
