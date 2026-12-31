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
  ProxyEditInput,
  ProxyPlan,
  ProxyProfile,
  ProxyState,
  ProxyTarget,
  SystemProxyRaw
} from '../shared/contract'
import { readGitProxy, readIniKey, writeGitKey, writeIniKey } from './ini'
import {
  assertProxyUrl,
  hasChanges,
  parseSystemProxy,
  planTargetEdit,
  planTargets,
  systemProxyValue
} from './proxy-plan'
import {
  readRegistry,
  state as registryState,
  validateRegistryUrl,
  writeRegistry
} from './registry'
import * as hostsApi from './hosts'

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
 * 只读：系统代理的原始状态。
 *
 * 给网络诊断的本机上下文用 —— 诊断是直连，浏览器走系统代理，
 * 两边不一致时要能说清楚「浏览器走的是哪个代理」。
 */
export async function systemProxyRaw(): Promise<SystemProxyRaw> {
  const raw = await readSystem()
  return { enable: raw.enable !== 0, server: raw.server, override: raw.override }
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
# 空值也要删掉，不能「什么都不做」：清空代理后留着旧的排除列表，
# 下次再配代理时会把那串没人记得的地址重新带出来。
if ($override) {
  Set-ItemProperty -Path $key -Name ProxyOverride -Value $override -Type String
} else {
  Remove-ItemProperty -Path $key -Name ProxyOverride -ErrorAction SilentlyContinue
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

/**
 * 按代理地址写。应用方案用，会顺带打开 ProxyEnable。
 *
 * 原来还有一个 writeSystemRaw() 用来「按原始状态还原」，现在不需要了：
 * 还原的语义是「回到默认（空）」，直接 writeSystemValue(0, '', '') 就行。
 */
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
  const [system, npmrc, gitconfig, hostsState] = await Promise.all([
    readSystem(),
    Promise.resolve(readText(USER_NPMRC)),
    Promise.resolve(readText(USER_GITCONFIG)),
    // hosts 要读系统文件，失败时 snapshot 自己会给 readable: false。
    hostsApi.snapshot().catch(() => null)
  ])

  return {
    system: system.enable ? parseSystemProxy(system.server) : '',
    git: readGitProxy(gitconfig, 'http', 'proxy') ?? '',
    npm: readIniKey(npmrc, 'proxy') ?? '',
    // 第四项：npm 源。和上面三项同一个文件，只是键名不同。
    registry: readRegistry(npmrc) ?? '',
    // 第五项：hosts 托管块。多行内容用 \n 连起来，界面按行拆。
    hosts: hostsState?.managed.join('\n') ?? ''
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
    npm: readIniKey(npmrc, 'proxy') ?? '',
    registry: readRegistry(npmrc) ?? ''
  }
}

/* ---------- 对外接口 ---------- */

/**
 * 统一备份：代理与 npm 源共用一份。
 *
 * 两者写的是同一份 ~/.npmrc（proxy / https-proxy / registry 三行），
 * 分开备份会让「还原」只退回一半 —— 用户点还原时预期是整份配置回到原样。
 *
 * 这几个入口给 registry.ts 用：它自己不再维护 .npmrc.toolset.bak，
 * 一律走这里，避免两套备份各说各话。
 */
export async function hasUnifiedBackup(): Promise<boolean> {
  return (await readBackup()) !== null
}

export async function readUnifiedBackup(): Promise<ProxyBackup | null> {
  return readBackup()
}

/**
 * 首次改动前记下原值。
 *
 * 只在没有备份时写 —— 备份代表「我动手之前的样子」，
 * 每次覆盖就变成「回到上一次」，不是「回到原样」。
 */
export async function ensureUnifiedBackup(): Promise<void> {
  if ((await readBackup()) !== null) return
  await writeBackup(await captureBackup())
}

/** 环境变量里的代理。只读展示，不参与写入。 */
function envEntries(): { key: string; value: string }[] {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
  return keys
    .map((key) => ({ key, value: process.env[key] ?? '' }))
    .filter((item) => item.value !== '')
}

export async function state(): Promise<ProxyState> {
  const [actual, profiles, applied, backup, registry, hostsState] = await Promise.all([
    readActual(),
    readProfiles(),
    readApplied(),
    readBackup(),
    // 源列表与测速结果从 registry 那边取：它们本就是同一份配置的两个侧面。
    registryState(),
    // hosts 托管块的元信息：页面要用 file / readable / others 画那一行。
    hostsApi.snapshot()
  ])
  return {
    actual,
    profiles,
    appliedProfileId: applied,
    hasBackup: backup !== null,
    env: envEntries(),
    sources: registry.sources,
    speeds: registry.speeds,
    hosts: hostsState
  }
}

export async function plan(profileId: string): Promise<ProxyPlan> {
  const profiles = await readProfiles()
  const profile = profiles.find((item) => item.id === profileId)
  if (!profile) throw new Error('找不到这个代理方案')
  const actual = await readActual()
  return planTargets({
    http: profile.http,
    https: profile.https,
    noProxy: profile.noProxy,
    registry: profile.registry,
    targets: profile.targets,
    actual
  })
}

/**
 * 预览：按单项算差异，不写盘。
 *
 * 界面现在直接改配置，而且一次只改一行 ——
 * 所以入参是「哪一项 + 要写成什么」，而不是一份含四项的配置。
 */
export async function previewEdit(input: ProxyEditInput): Promise<ProxyPlan> {
  const actual = await readActual()
  return planTargetEdit({
    target: normalizeTarget(input.target),
    value: String(input.value ?? ''),
    noProxy: input.noProxy,
    actual
  })
}

/**
 * 应用一项配置。写入前自动备份。
 *
 * 只写 target 指的那一处：改系统代理不会碰 git 和 npm 的地址。
 * 这是这一版的核心 —— 四项各自独立，用户想只改一处就只改一处。
 */
export async function applyEdit(input: ProxyEditInput): Promise<ProxyApplyResult> {
  const target = normalizeTarget(input.target)
  const actual = await readActual()
  const prepared = planTargetEdit({
    target,
    value: String(input.value ?? ''),
    noProxy: input.noProxy,
    actual
  })
  if (prepared.blockers.length > 0) throw new Error(prepared.blockers.join('；'))
  if (!hasChanges(prepared)) {
    return { applied: [], actual }
  }

  await ensureUnifiedBackup()
  const results = await writeChanges(prepared, String(input.noProxy ?? '').trim())

  // 半成功时界面仍显示实际值，用户能看出还有问题。
  return { applied: results, actual: await readActual() }
}

/** 界面传上来的 target 不可信，按白名单收窄。 */
function normalizeTarget(value: unknown): ProxyTarget {
  if (
    value === 'system' ||
    value === 'git' ||
    value === 'npm' ||
    value === 'registry' ||
    value === 'hosts'
  ) {
    return value
  }
  throw new Error(`未知的代理项：${String(value)}`)
}

/**
 * 按改动清单落盘。
 *
 * 方案应用与新界面共用这一段，避免出现两套写入逻辑。
 *
 * npmrc 的两项（npm 代理、npm 源）必须在一次「读-改-写」里完成：
 * writeIniKey / writeRegistry 都是「读全文 → 改一行 → 写回」，
 * 各自读一次再写，后写的会把先写的覆盖掉 —— 表现是「配了代理，
 * 源被重置了」，或者反过来。所以先把 npmrc 的两项攒起来，最后写一次。
 */
async function writeChanges(
  prepared: ProxyPlan,
  noProxy: string
): Promise<ProxyApplyResult['applied']> {
  const results: ProxyApplyResult['applied'] = []

  const npmrcChanges = prepared.changes.filter(
    (change) => change.target === 'npm' || change.target === 'registry'
  )

  for (const change of prepared.changes) {
    if (change.target === 'npm' || change.target === 'registry') continue
    try {
      if (change.target === 'system') {
        // 界面上只有一个地址：http 与 https 同值，注册表里就是单个 host:port。
        await writeSystem(systemProxyValue(change.to, change.to), noProxy)
      } else if (change.target === 'hosts') {
        /*
         * hosts 走提权写入，会弹 UAC。
         *
         * change.to 是多行文本（行之间 \n），writeManaged 内部再校验一次
         * 并负责「只替换托管块、块外逐字保留」。
         */
        await hostsApi.writeManaged(change.to ? change.to.split('\n') : [])
      } else {
        /*
         * git 的 http 与 https 两段都要写，包括值为空的时候。
         *
         * 只写 http 段、https 段留着旧值，表现是「清空了代理，
         * git 拉私有库还在走旧代理」—— 原来用 `if (change.to)` 挡住，
         * 正是这个 bug。writeGitKey 传空串会删掉那一行，所以直接两段都写。
         */
        const text = readText(USER_GITCONFIG)
        const httpNext = writeGitKey(text, 'http', 'proxy', change.to)
        const next = writeGitKey(httpNext, 'https', 'proxy', change.to)
        mkdirSync(dirname(USER_GITCONFIG), { recursive: true })
        writeFileSync(USER_GITCONFIG, next, 'utf8')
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

  if (npmrcChanges.length > 0) {
    try {
      let text = readText(USER_NPMRC)
      for (const change of npmrcChanges) {
        if (change.target === 'npm') {
          text = writeIniKey(text, 'proxy', change.to)
          text = writeIniKey(text, 'https-proxy', change.to)
          // noproxy 只增不减：清空代理时保留用户原来的排除列表，那是他自己的配置。
          if (noProxy) text = writeIniKey(text, 'noproxy', noProxy)
        } else {
          text = writeRegistry(text, change.to)
        }
      }
      mkdirSync(dirname(USER_NPMRC), { recursive: true })
      writeFileSync(USER_NPMRC, text, 'utf8')
      for (const change of npmrcChanges) {
        results.push({ target: change.target, ok: true, error: null })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      for (const change of npmrcChanges) {
        results.push({ target: change.target, ok: false, error: message })
      }
    }
  }

  return results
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
    /*
     * npm 源是四项里的第四项，和 http/https 并列。
     * 空串表示这一项不参与（保持现状），不强制必须选一个。
     */
    registry: validateRegistryUrl(String(input.registry ?? '')),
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
  const prepared = planTargets({
    http: profile.http,
    https: profile.https,
    noProxy: profile.noProxy,
    registry: profile.registry,
    targets: profile.targets,
    actual
  })
  if (prepared.blockers.length > 0) throw new Error(prepared.blockers.join('；'))
  if (!hasChanges(prepared)) {
    return { applied: [], actual }
  }

  // 首次写入前备份四处当前值。之后不再覆盖。
  await ensureUnifiedBackup()

  const results = await writeChanges(prepared, profile.noProxy.trim())

  // 只有全都成功才记「已应用」。半成功时界面继续显示未应用，
  // 用户能看出还有问题，而不是以为已经切好了。
  if (results.every((item) => item.ok)) await writeApplied(profile.id)

  return { applied: results, actual: await readActual() }
}

/**
 * 还原代理：回到默认状态，也就是「什么都不配」。
 *
 * 不是「回到备份里那份历史快照」。
 *
 * 这条改过：原来读 proxy-backup.json 把值写回去，于是「还原」等于
 * 「回到我第一次动手之前的样子」—— 如果第一次动手前机器上已经配了
 * 127.0.0.1:9753，那还原后还是 9753，用户看到的是「点了还原没清掉」。
 * 对用户来说「默认」就是没配过：系统代理关掉、git 两段删掉、
 * npm 的 proxy/https-proxy 删掉。这才是还原该有的样子。
 *
 * npm 源（registry）不动：它不是代理，是包源，清掉会让人装不了包。
 */
export async function restore(): Promise<ProxyApplyResult> {
  const results: ProxyApplyResult['applied'] = []

  try {
    // 关掉并删掉地址。override 一并清掉，否则会留下一个没人用的排除列表。
    await writeSystemValue(0, '', '')
    results.push({ target: 'system', ok: true, error: null })
  } catch (error) {
    results.push({
      target: 'system',
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }

  try {
    // 两段都传空串：writeGitKey 会删掉那一行，段落空了连段头一起删。
    const text = readText(USER_GITCONFIG)
    const httpNext = writeGitKey(text, 'http', 'proxy', '')
    const next = writeGitKey(httpNext, 'https', 'proxy', '')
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
    /*
     * npm 只清代理两行，registry 原样留着。
     *
     * 分两次「读-改-写」会互相覆盖，所以一次改完再写。
     * writeIniKey 传空串就是删掉那一行。
     */
    let text = readText(USER_NPMRC)
    text = writeIniKey(text, 'proxy', '')
    text = writeIniKey(text, 'https-proxy', '')
    mkdirSync(dirname(USER_NPMRC), { recursive: true })
    writeFileSync(USER_NPMRC, text, 'utf8')
    results.push({ target: 'npm', ok: true, error: null })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    results.push({ target: 'npm', ok: false, error: message })
  }

  if (results.every((item) => item.ok)) await writeApplied(null)
  return { applied: results, actual: await readActual() }
}
