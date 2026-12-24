/**
 * 把 build/icon.png 转成 Windows 需要的多尺寸 .ico。
 *
 * NSIS 的 installerIcon / uninstallerIcon 只认 .ico，
 * 给 PNG 会报 "invalid icon file"。electron-builder 对 win.icon
 * 会自动转换，但 installerIcon 是直接传给 makensis 的，不转。
 *
 * 用 Electron 自带的 nativeImage 做缩放，再用 PNG 数据拼 ICO 容器。
 * 不引第三方依赖：ICO 格式本身很简单，一个头部 + 若干条目录项 + PNG 数据。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'build', 'icon.png')
const target = path.join(root, 'build', 'icon.ico')

if (!existsSync(source)) {
  console.error(`[ico] 找不到源文件：${source}`)
  process.exit(1)
}

/** Windows 图标常用尺寸。小尺寸必须单独渲染，靠缩放会糊。 */
const SIZES = [16, 24, 32, 48, 64, 128, 256]

/**
 * 用 Electron 的 nativeImage 缩放，拿到各尺寸的像素数据。
 *
 * 单独起一个 electron 进程跑主进程脚本：普通 node 里没有 nativeImage，
 * 而 nodeIntegration 环境又拿不到它。app.whenReady 之后才能用。
 *
 * 这里同时导出两种形态：
 *   - bitmap：nativeImage.toBitmap() 的 BGRA 原始像素，给 DIB 帧用。
 *   - png：给 256 那一帧用（Windows 只对 256 保证支持 PNG 压缩帧）。
 */
const script = `
const { app, nativeImage } = require('electron')
const fs = require('node:fs')

app.whenReady().then(() => {
  const img = nativeImage.createFromPath(${JSON.stringify(source)})
  if (img.isEmpty()) {
    console.error('[ico] 源图读不出来')
    app.exit(1)
    return
  }
  const out = {}
  for (const size of ${JSON.stringify(SIZES)}) {
    const resized = img.resize({ width: size, height: size, quality: 'best' })
    out[size] = {
      png: resized.toPNG().toString('base64'),
      bitmap: resized.toBitmap().toString('base64')
    }
  }
  fs.writeFileSync(${JSON.stringify(path.join(root, 'build', '.ico-sizes.json'))}, JSON.stringify(out))
  app.exit(0)
})
`

const tmpScript = path.join(root, 'build', '.ico-gen.cjs')
writeFileSync(tmpScript, script, 'utf8')

// 关键：清掉 ELECTRON_RUN_AS_NODE，否则 electron 会当成纯 node 跑，拿不到 app / nativeImage
const childEnv = { ...process.env }
delete childEnv.ELECTRON_RUN_AS_NODE

try {
  execFileSync(
    path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    [tmpScript, '--no-sandbox', '--disable-gpu'],
    { cwd: root, stdio: 'inherit', timeout: 90000, env: childEnv }
  )
} catch (error) {
  console.error('[ico] 缩放失败：', error.message)
  process.exit(1)
}

const sizesFile = path.join(root, 'build', '.ico-sizes.json')
if (!existsSync(sizesFile)) {
  console.error('[ico] 没有生成尺寸数据')
  process.exit(1)
}

const raw = JSON.parse(readFileSync(sizesFile, 'utf8'))

/**
 * 把 BGRA 像素打成 DIB（BITMAPINFOHEADER + 自下而上像素 + AND 掩码）。
 *
 * 为什么要 DIB 而不是 PNG：
 *   Windows 只对 256×256 这一帧保证支持 PNG 压缩。16/32/48 这些任务栏、
 *   资源管理器真正用到的尺寸，官方图标（chrome.exe、electron.exe）都是 DIB。
 *   小尺寸塞 PNG 帧，shell 取图标那条路径会取不到，回退成默认图标。
 *
 * 位深固定 32 位 BGRA。高度写成两倍：ICO 约定 DIB 的 biHeight 要包含
 * 图像 + AND 掩码两部分，否则资源管理器会按错误行数解析。
 * AND 掩码全 0 即可 —— 32 位图靠 alpha 通道做透明，掩码只对 1 位透明有意义。
 */
function toDib(size, bitmapB64) {
  const bgra = Buffer.from(bitmapB64, 'base64')
  const maskRowBytes = Math.ceil(size / 32) * 4
  const maskBytes = maskRowBytes * size
  const header = Buffer.alloc(40)

  header.writeUInt32LE(40, 0) // biSize
  header.writeInt32LE(size, 4) // biWidth
  header.writeInt32LE(size * 2, 8) // biHeight：图像 + 掩码
  header.writeUInt16LE(1, 12) // biPlanes
  header.writeUInt16LE(32, 14) // biBitCount
  header.writeUInt32LE(0, 16) // biCompression = BI_RGB
  header.writeUInt32LE(size * size * 4 + maskBytes, 20) // biSizeImage
  header.writeInt32LE(0, 24) // biXPelsPerMeter
  header.writeInt32LE(0, 28) // biYPelsPerMeter
  header.writeUInt32LE(0, 32) // biClrUsed
  header.writeUInt32LE(0, 36) // biClrImportant

  // DIB 是自下而上存的，nativeImage 给的是自上而下，逐行翻转。
  const rows = []
  for (let y = size - 1; y >= 0; y--) {
    rows.push(bgra.subarray(y * size * 4, (y + 1) * size * 4))
  }

  return Buffer.concat([header, ...rows, Buffer.alloc(maskBytes)])
}

/**
 * 拼 ICO 容器。
 *
 * 结构：ICONDIR(6) + ICONDIRENTRY×N(16 each) + 各图数据。
 * 目录项里宽高存 0 表示 256。
 * 帧格式：256 用 PNG，其余用 DIB（见 toDib 的说明）。
 */
const images = SIZES.map((size) => ({
  size,
  data: size >= 256 ? Buffer.from(raw[size].png, 'base64') : toDib(size, raw[size].bitmap)
}))
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // type: 1 = icon
header.writeUInt16LE(images.length, 4)

let offset = 6 + images.length * 16
const entries = []
for (const { size, data } of images) {
  const entry = Buffer.alloc(16)
  entry.writeUInt8(size >= 256 ? 0 : size, 0) // width
  entry.writeUInt8(size >= 256 ? 0 : size, 1) // height
  entry.writeUInt8(0, 2) // 调色板数
  entry.writeUInt8(0, 3) // reserved
  entry.writeUInt16LE(1, 4) // 色彩平面
  entry.writeUInt16LE(32, 6) // 位深
  entry.writeUInt32LE(data.length, 8)
  entry.writeUInt32LE(offset, 12)
  entries.push(entry)
  offset += data.length
}

mkdirSync(path.dirname(target), { recursive: true })
writeFileSync(target, Buffer.concat([header, ...entries, ...images.map((i) => i.data)]))

// 清理中间文件，避免它们被 prettier 扫到导致 format:check 失败
for (const f of [tmpScript, sizesFile]) {
  try {
    unlinkSync(f)
  } catch {
    /* 删不掉不影响结果 */
  }
}

console.log(`[ico] 已生成 ${target}`)
console.log(`[ico] 包含尺寸：${SIZES.join(', ')}`)
console.log(`[ico] 文件大小：${(readFileSync(target).length / 1024).toFixed(1)} KB`)
