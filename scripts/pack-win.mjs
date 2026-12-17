/**
 * Windows 安装包：先 electron-vite 构建，再交给 electron-builder 打 NSIS。
 *
 * 两个坑都在这里绕开：
 *   1) 打包时不能开着窗口，否则 electron-builder 会锁住 win-unpacked，改名 EPERM。
 *   2) 产物不要直接落在仓库里。编辑器（Cursor）会索引仓库内的文件，
 *      解压出来的 default_app.asar 被它占住，win-unpacked 改名就 EBUSY。
 *      所以先打到系统临时目录，只把安装包相关文件拷回 release/。
 *
 * 与 CI（release-desktop.yml）的差别：本地不上传 Release，也不带任何 token，
 * 产物只落在 release/，用来在本机验证安装与自动更新。
 *
 * 用法：
 *   npm run pack:win            # 完整打包（NSIS 安装包）
 *   npm run pack:dir            # 只产出免安装目录，验证更快
 *   npm run pack:win -- --skip-build
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dirOnly = args.includes('--dir')
const skipBuild = args.includes('--skip-build')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const release = path.join(root, 'release')
const stage = path.join(os.tmpdir(), 'toolset-release')

function runNode(entry, commandArgs) {
  console.log(`\n[pack] $ node ${entry} ${commandArgs.join(' ')}`)
  execFileSync(process.execPath, [path.join(root, entry), ...commandArgs], {
    cwd: root,
    stdio: 'inherit',
    env: buildEnv()
  })
}

/** 不让本地环境里的 token 混进打包：发布由流水线负责。 */
function buildEnv() {
  const env = { ...process.env }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  delete env.EP_GH_TOKEN
  return env
}

function runningApp() {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-Process -Name Toolset,electron -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id'
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    )
    return out.trim() !== ''
  } catch {
    return false
  }
}

function humanSize(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

if (!process.env.GITHUB_ACTIONS && runningApp()) {
  console.error('[pack] 还有窗口在运行。先关掉应用（或停掉 npm run dev），再重新打包。')
  process.exit(1)
}

if (!skipBuild) {
  runNode('node_modules/electron-vite/bin/electron-vite.js', ['build'])
} else if (!existsSync(path.join(root, 'out', 'main', 'index.js'))) {
  console.error('[pack] out/main/index.js 不存在，不能 --skip-build。')
  process.exit(1)
} else {
  console.log('[pack] --skip-build：沿用现有 out/。')
}

/*
 * NSIS 的 installerIcon 只认 .ico，给 PNG 会报 "invalid icon file"。
 * 每次打包前从 build/icon.png 重新生成，保证图标改了不会忘。
 */
runNode('scripts/make-ico.mjs', [])

rmSync(stage, { recursive: true, force: true })

const config = [
  `--config.directories.output=${stage}`,
  // 更新源与 package.json 的 build.publish 一致；这里只生成 latest.yml，不上传。
  '--config.publish.provider=github',
  '--config.publish.owner=shaohui-jin',
  '--config.publish.repo=toolset'
]

runNode('node_modules/electron-builder/cli.js', [
  '--win',
  ...(dirOnly ? ['--dir'] : ['nsis']),
  '--x64',
  '--publish',
  'never',
  ...config
])

if (!existsSync(stage)) {
  console.error('[pack] 临时目录里没有产物，打包失败。')
  process.exit(1)
}

// 只把发布需要的东西拷回仓库：安装包、增量块、更新描述文件。
const publishable = (name) =>
  name.endsWith('.exe') || name.endsWith('.blockmap') || name === 'latest.yml'

/**
 * 清掉上一次的产物。这里不 rmSync 整个 release：
 * 残留的 win-unpacked 里可能有被编辑器/杀软占住的 asar，整目录删除会 EPERM，
 * 连带把这次成功的打包也判成失败。逐个文件删，删不掉的记下来后面提示。
 */
mkdirSync(release, { recursive: true })
const stuck = []
for (const name of readdirSync(release)) {
  try {
    rmSync(path.join(release, name), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 200
    })
  } catch {
    stuck.push(name)
  }
}
if (stuck.length > 0) {
  console.warn(`[pack] 这些旧产物被占用，没能清掉：${stuck.join(', ')}`)
  console.warn('[pack] 不影响本次打包；要清理请关掉编辑器索引或重启后再删。')
}

const copied = []
for (const name of readdirSync(stage)) {
  const from = path.join(stage, name)
  if (publishable(name)) {
    cpSync(from, path.join(release, name), { force: true })
    copied.push(name)
  } else if (dirOnly && name === 'win-unpacked') {
    // 免安装目录留在临时目录里跑，不往仓库拷：仓库内的 asar 会被编辑器占住。
    console.log(`\n[pack] 免安装目录（临时，可直接跑里面的 Toolset.exe）：\n  ${from}`)
    // --dir 不写 app-update.yml，这一份跑起来查不到更新源，属正常。
    console.log('[pack] 注意：--dir 不生成 app-update.yml，免安装目录里验证不到自动更新，')
    console.log('[pack]       更新要装 NSIS 包或跑完整 npm run pack:win 才能验证。')
  }
}

console.log('\n[pack] 产物：')
if (copied.length === 0) {
  if (dirOnly) {
    console.log('  （--dir 只产出免安装目录，没有安装包）')
  } else {
    console.error('[pack] release 目录里没有安装包，检查 electron-builder 输出。')
    process.exit(1)
  }
}
for (const name of copied) {
  console.log(
    `  ${humanSize(statSync(path.join(release, name)).size).padStart(9)}  ${path.join(release, name)}`
  )
}

console.log(`
[pack] 本地验证：
  1) 关掉开发窗口，双击 release 里的安装包
  2) 打开「工具集」，看侧栏底部版本号与「检查更新」
  3) 自动更新要有更高的版本 + GitHub Release 才能看到下载进度，单机只能确认按钮不报错
`)
