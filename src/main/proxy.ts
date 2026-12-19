import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import type {
  ProxyActual,
  ProxyApplyResult,
  ProxyBackup,
  ProxyPlan,
  ProxyProfile,
  ProxyState,
  SystemProxyRaw
} from '../shared/contract'
import { readGitProxy, readIniKey, writeGitKey, writeIniKey } from './ini'
import {
  assertProxyUrl,
  hasChanges,
  parseSystemProxy,
  planProxy,
  systemProxyValue
} from './proxy-plan'

const execFileAsync = promisify(execFile)

/**
 * 代理切换。
 *
 * 四处各管各的，一处失败不影响其他处 —— 但失败必须如实回报，
 * 不能显示「已应用」而实际上只有一半生效。
 *
 * 和 hosts 的关键区别：这些全在 HKCU 与用户目录下，**不需要管理员权限**，
 * 所以不走 UAC，也就不需要那套提权临时文件的复杂流程。
 */

const USER_NPMRC = join(homedir(), '.npmrc')
const USER_GITCONFIG = join(homedir(), '.gitconfig')
const REG_PATH = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/** 用户数据目录由 index.ts 注入，proxy.ts 自己不引 electron。 */
export interface ProxyStore {
  readProfiles: () => Promise<ProxyProfile[]>
  writeProfiles: (items: ProxyProfile[]) => Promise<void>
  readApplied: () => Promise<string | null>
  writeApplied: (id: string | null) => Promise<void>
  readBackup: () => Promise<ProxyBackup | null>
  writeBackup: (value: ProxyBackup) => Promise<void>
}

let store: ProxyStore | null = null

export function useProxyStore(next: ProxyStore): void {
  store = next
}

/** 没有注入 store 时的内存兜底，保证测试与早期调用不崩。 */
let memoryProfiles: ProxyProfile[] = []
let memoryApplied: string | null = null
let memoryBackup: ProxyBackup | null = null

/* ---------- 读当前实际值 ---------- */

function readText(file: string): string {
  if (!existsSync(file)) return ''
  try {
    return readFileSync(file, 'utf8')
  } catch {
    // 读不动就当空。写入前会再确认一次（见 apply 里的备份），
    // 这里宽松是为了让页面能显示出来，而不是直接报错打不开。
    return ''
  }
}

/**
 * 读注册表里的系统代理。
 *
 * PowerShell 而不是 reg.exe：需要同时读两个值（ProxyEnable / ProxyServer），
 * reg query 只能一个个来，两次启动 powershell 太慢。
 */
const READ_SYSTEM_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$key = Get-ItemProperty -Path '${REG_PATH}'
[pscustomobject]@{
  enable = if ($null -ne $key.ProxyEnable) { [int]$key.ProxyEnable } else { 0 }
  server = if ($null -ne $key.ProxyServer) { [string]$key.ProxyServer } else { '' }
  override = if ($null -ne $key.ProxyOverride) { [string]$key.ProxyOverride } else { '' }
} | ConvertTo-Json -Compress
`.trim()

interface SystemProxyRawInternal {
  enable: number
  server: string
  override: string
}

async function readSystem(): Promise<SystemProxyRawInternal> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        READ_SYSTEM_SCRIPT
      ],
      { windowsHide: true, timeout: 8000, encoding: 'utf8' }
    )
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
    return {
      enable: Number(parsed.enable) || 0,
      server: typeof parsed.server === 'string' ? parsed.server : '',
      override: typeof parsed.override === 'string' ? parsed.override : ''
    }
  } catch {
    return { enable: 0, server: '', override: '' }
  }
}

/**
 * 写系统代理并立刻生效。
 *
 * 只改注册表不会让已运行的程序重新读配置，必须调 InternetSetOption 通知。
 * 不通知的话，表现是「注册表已经是新值，但浏览器还在走旧代理」，
 * 用户会以为工具没生效。
 *
 * 值全部走环境变量传入，不拼进脚本：代理地址来自用户输入，
 * 拼进 PowerShell 等于给了注入面。
 */
const WRITE_SYSTEM_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$enable = [int]$env:TOOLSET_PROXY_ENABLE
$server = [string]$env:TOOLSET_PROXY_SERVER
$override = [string]$env:TOOLSET_PROXY_OVERRIDE

$key = '${REG_PATH}'
Set-ItemProperty -Path $key -Name ProxyEnable -Value $enable -Type DWord
if ($server) {
  Set-ItemProperty -Path $key -Name ProxyServer -Value $server -Type String
} else {
  Remove-ItemProperty -Path $key -Name ProxyServer -ErrorAction SilentlyContinue
}
if ($override) {
  Set-ItemProperty -Path $key -Name ProxyOverride -Value $override -Type String
}

# 通知系统配置变了。不调这个，浏览器要重启才认新代理。
$signature = @'
[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
public static extern bool InternetSetOption(System.IntPtr hInternet, int dwOption, System.IntPtr lpBuffer, int dwBufferLength);
'@
try {
  $wininet = Add-Type -MemberDefinition $signature -Name WinInet -Namespace Toolset -PassThru
  [void]$wininet::InternetSetOption([System.IntPtr]::Zero, 39, [System.IntPtr]::Zero, 0)
  [void]$wininet::InternetSetOption([System.IntPtr]::Zero, 37, [System.IntPtr]::Zero, 0)
} catch {
  # 通知失败不影响注册表已写入，只是要重启浏览器才生效。
  [Console]::Error.WriteLine('INTERNET_OPTION_REFRESH_FAILED')
}
'ok'
`.trim()

/** 按原始状态写注册表。还原用，保留「关着但留了地址」这种状态。 */
async function writeSystemRaw(raw: SystemProxyRaw): Promise<void> {
  await writeSystemValue(raw.enable ? 1 : 0, raw.server, raw.override)
}

/** 按代理地址写。应用方案用，会顺带打开 ProxyEnable。 */
async function writeSystem(server: string, noProxy: string): Promise<void> {
  const enable = server ? 1 : 0
  const override = server && noProxy ? noProxy.replace(/,/g, ';') : ''
  await writeSystemValue(enable, server, override)
}

/** 真正落注册表的那一层。两个入口都走这里，避免两份实现跑偏。 */
async function writeSystemValue(enable: number, server: string, override: string): Promise<void> {
  const { stderr } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WRITE_SYSTEM_SCRIPT
    ],
    {
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
      env: {
        ...process.env,
        TOOLSET_PROXY_ENABLE: String(enable),
        TOOLSET_PROXY_SERVER: server,
        TOOLSET_PROXY_OVERRIDE: override
      }
    }
  )
  if (stderr && /INTERNET_OPTION_REFRESH_FAILED/.test(stderr)) {
    throw new Error('代理已写入注册表，但没能通知系统刷新，浏览器可能要重启才生效')
  }
}

async function readActual(): Promise<ProxyActual> {
  const [system, npmrc, gitconfig] = await Promise.all([
    readSystem(),
    Promise.resolve(readText(USER_NPMRC)),
    Promise.resolve(readText(USER_GITCONFIG))
  ])

  return {
    system: system.enable ? parseSystemProxy(system.server) : '',
    git: readGitProxy(gitconfig, 'http', 'proxy') ?? '',
    npm: readIniKey(npmrc, 'proxy') ?? ''
  }
}

/* ---------- 方案读写 ---------- */

async function readProfiles(): Promise<ProxyProfile[]> {
  if (store) {
    try {
      return await store.readProfiles()
    } catch {
      return []
    }
  }
  return memoryProfiles
}

async function writeProfiles(items: ProxyProfile[]): Promise<void> {
  memoryProfiles = items
  if (store) {
    try {
      await store.writeProfiles(items)
    } catch {
      // 存不下不影响这次操作，页面照常显示。
    }
  }
}

async function readApplied(): Promise<string | null> {
  if (store) {
    try {
      return await store.readApplied()
    } catch {
      return null
    }
  }
  return memoryApplied
}

async function writeApplied(id: string | null): Promise<void> {
  memoryApplied = id
  if (store) {
    try {
      await store.writeApplied(id)
    } catch {
      // 同上。
    }
  }
}

async function readBackup(): Promise<ProxyBackup | null> {
  if (store) {
    try {
      return await store.readBackup()
    } catch {
      return null
    }
  }
  return memoryBackup
}

async function writeBackup(value: ProxyBackup): Promise<void> {
  memoryBackup = value
  if (store) {
    try {
      await store.writeBackup(value)
    } catch {
      // 同上。
    }
  }
}

/**
 * 记下「我动手之前的样子」。
 *
 * 系统代理存完整原始状态：这台机器上 `ProxyEnable=0` 但 `ProxyServer`
 * 里留着地址是常见配置（关掉代理但不想丢掉地址）。只存一个 URL 的话，
 * 还原时会把这个地址清掉，等于替用户做了决定。
 */
async function captureBackup(): Promise<ProxyBackup> {
  const [system, npmrc, gitconfig] = await Promise.all([
    readSystem(),
    Promise.resolve(readText(USER_NPMRC)),
    Promise.resolve(readText(USER_GITCONFIG))
  ])
  return {
    system: { enable: system.enable !== 0, server: system.server, override: system.override },
    git: readGitProxy(gitconfig, 'http', 'proxy') ?? '',
    npm: readIniKey(npmrc, 'proxy') ?? ''
  }
}

/* ---------- 对外接口 ---------- */

/** 环境变量里的代理。只读展示，不参与写入。 */
function envEntries(): { key: string; value: string }[] {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
  return keys
    .map((key) => ({ key, value: process.env[key] ?? '' }))
    .filter((item) => item.value !== '')
}

export async function state(): Promise<ProxyState> {
  const [actual, profiles, applied, backup] = await Promise.all([
    readActual(),
    readProfiles(),
    readApplied(),
    readBackup()
  ])
  return {
    actual,
    profiles,
    appliedProfileId: applied,
    hasBackup: backup !== null,
    env: envEntries()
  }
}

export async function plan(profileId: string): Promise<ProxyPlan> {
  const profiles = await readProfiles()
  const profile = profiles.find((item) => item.id === profileId)
  if (!profile) throw new Error('找不到这个代理方案')
  const actual = await readActual()
  return planProxy({ profile, actual })
}

export async function saveProfile(input: ProxyProfile): Promise<ProxyState> {
  const name = String(input.name ?? '').trim()
  if (!name) throw new Error('方案名不能为空')

  // 存之前先校验一遍地址：坏数据进了配置文件，下次打开页面就报错，
  // 而且用户不知道是哪一条坏的。
  const profile: ProxyProfile = {
    id: input.id || randomUUID(),
    name,
    http: assertProxyUrl(String(input.http ?? ''), 'HTTP 代理'),
    https: assertProxyUrl(String(input.https ?? ''), 'HTTPS 代理'),
    noProxy: String(input.noProxy ?? '').trim(),
    targets: {
      system: Boolean(input.targets?.system),
      git: Boolean(input.targets?.git),
      npm: Boolean(input.targets?.npm)
    }
  }

  const profiles = await readProfiles()
  const index = profiles.findIndex((item) => item.id === profile.id)
  if (index >= 0) profiles[index] = profile
  else profiles.push(profile)
  await writeProfiles(profiles)
  return state()
}

export async function deleteProfile(id: string): Promise<ProxyState> {
  const profiles = (await readProfiles()).filter((item) => item.id !== id)
  await writeProfiles(profiles)
  // 删掉的正好是上次应用的那个，就把「已应用」也清掉，否则界面会指向不存在的方案。
  if ((await readApplied()) === id) await writeApplied(null)
  return state()
}

/**
 * 应用方案。
 *
 * 顺序是先备份再写。备份只在第一次覆盖 —— 它代表「我动手之前的样子」，
 * 后续每次切换都覆盖的话，还原就变成「回到上一次」，不是「回到原样」。
 */
export async function apply(profileId: string): Promise<ProxyApplyResult> {
  const profiles = await readProfiles()
  const profile = profiles.find((item) => item.id === profileId)
  if (!profile) throw new Error('找不到这个代理方案')

  const actual = await readActual()
  const prepared = planProxy({ profile, actual })
  if (prepared.blockers.length > 0) throw new Error(prepared.blockers.join('；'))
  if (!hasChanges(prepared)) {
    return { applied: [], actual }
  }

  // 首次写入前备份三处当前值。之后不再覆盖。
  if ((await readBackup()) === null) await writeBackup(await captureBackup())

  const results: ProxyApplyResult['applied'] = []
  const noProxy = profile.noProxy.trim()

  for (const change of prepared.changes) {
    try {
      if (change.target === 'system') {
        await writeSystem(systemProxyValue(profile.http, profile.https), noProxy)
      } else if (change.target === 'git') {
        const text = readText(USER_GITCONFIG)
        const next = writeGitKey(text, 'http', 'proxy', change.to)
        mkdirSync(dirname(USER_GITCONFIG), { recursive: true })
        writeFileSync(USER_GITCONFIG, next, 'utf8')
        // https 的仓库走 http.https://... 这种子段，也一起写。
        if (change.to) {
          const again = readText(USER_GITCONFIG)
          writeFileSync(USER_GITCONFIG, writeGitKey(again, 'https', 'proxy', change.to), 'utf8')
        }
      } else {
        const text = readText(USER_NPMRC)
        let next = writeIniKey(text, 'proxy', change.to)
        next = writeIniKey(next, 'https-proxy', change.to)
        if (noProxy) next = writeIniKey(next, 'noproxy', noProxy)
        mkdirSync(dirname(USER_NPMRC), { recursive: true })
        writeFileSync(USER_NPMRC, next, 'utf8')
      }
      results.push({ target: change.target, ok: true, error: null })
    } catch (error) {
      results.push({
        target: change.target,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  // 只有全都成功才记「已应用」。半成功时界面继续显示未应用，
  // 用户能看出还有问题，而不是以为已经切好了。
  if (results.every((item) => item.ok)) await writeApplied(profile.id)

  return { applied: results, actual: await readActual() }
}

/** 还原到备份里的值。 */
export async function restore(): Promise<ProxyApplyResult> {
  const backup = await readBackup()
  if (!backup) throw new Error('还没有备份，先应用一次方案才会生成备份')

  const results: ProxyApplyResult['applied'] = []

  try {
    // 按原始状态还原：原来就是「关着但留了地址」的，还原后还是那样。
    await writeSystemRaw(backup.system)
    results.push({ target: 'system', ok: true, error: null })
  } catch (error) {
    results.push({
      target: 'system',
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }

  try {
    const text = readText(USER_GITCONFIG)
    const value = backup.git ? backup.git : ''
    let next = writeGitKey(text, 'http', 'proxy', value)
    next = writeGitKey(next, 'https', 'proxy', value)
    writeFileSync(USER_GITCONFIG, next, 'utf8')
    results.push({ target: 'git', ok: true, error: null })
  } catch (error) {
    results.push({
      target: 'git',
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }

  try {
    const text = readText(USER_NPMRC)
    let next = writeIniKey(text, 'proxy', backup.npm)
    next = writeIniKey(next, 'https-proxy', backup.npm)
    writeFileSync(USER_NPMRC, next, 'utf8')
    results.push({ target: 'npm', ok: true, error: null })
  } catch (error) {
    results.push({
      target: 'npm',
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }

  if (results.every((item) => item.ok)) await writeApplied(null)
  return { applied: results, actual: await readActual() }
}
