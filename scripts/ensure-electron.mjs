/**
 * 确保 Electron 二进制就位。
 *
 * Electron 45 的 npm 包不带 postinstall，`npm install` 之后 node_modules/electron/dist
 * 是空的，而 `npm run dev` 和打包都需要里面的 electron.exe。这里补一次下载。
 *
 * 镜像走环境变量 ELECTRON_MIRROR；国内网络下默认用 npmmirror。
 * 已存在就跳过，重复执行不会重复下载。
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const electronDir = path.dirname(require.resolve('electron/package.json'))

if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') {
  process.exit(0)
}

const binary = path.join(
  electronDir,
  'dist',
  process.platform === 'win32'
    ? 'electron.exe'
    : process.platform === 'darwin'
      ? 'Electron.app'
      : 'electron'
)

if (existsSync(binary)) {
  console.log('[ensure-electron] 二进制已就位，跳过下载。')
  process.exit(0)
}

console.log('[ensure-electron] 缺少 Electron 二进制，开始下载…')
process.env.ELECTRON_MIRROR =
  process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/'

try {
  await import(pathToFileURL(path.join(electronDir, 'install.js')).href)
} catch (error) {
  console.error('[ensure-electron] 下载失败：', error instanceof Error ? error.message : error)
  console.error('[ensure-electron] 可以手动重试：node scripts/ensure-electron.mjs')
  process.exit(1)
}
