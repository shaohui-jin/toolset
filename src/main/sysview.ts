import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import type { InstalledApp, ScheduledTask, ServiceItem, StartupItem } from '../shared/contract'
import {
  assertUninstallId,
  isMsiExec,
  parseUninstallString,
  registryFlagOn,
  uninstallLaunchable
} from './sysview-uninstall'

const execFileAsync = promisify(execFile)

/**
 * 本机系统视图：服务、启动项、计划任务、已安装软件。
 *
 * 这一页回答的是「这台机器上到底装了什么、跑着什么」，
 * 和具体项目无关 —— 是纯粹的横切视角。
 *
 * 最有价值的输出不是「有哪些」，而是「哪些是残留」：
 * 启动项指向的文件已经不存在、软件卸载了但注册表还留着条目。
 * 这些东西会让机器越用越慢，而用户在设置里看不到它们。
 */

async function runPowerShell(
  script: string,
  extraEnv?: Record<string, string>,
  timeout = 60000
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
        timeout,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env
      }
    )
    return stdout
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    throw new Error(`PowerShell 调用失败：${text.split(/\r?\n/)[0] ?? text}`)
  }
}

function parseJson(raw: string): unknown[] {
  const text = raw.trim()
  if (!text) return []
  try {
    const parsed = JSON.parse(text) as unknown
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

/* ---------- 服务 ---------- */

const SERVICE_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = foreach ($s in (Get-CimInstance Win32_Service -ErrorAction SilentlyContinue)) {
  [pscustomobject]@{
    name = [string]$s.Name
    display = [string]$s.DisplayName
    state = [string]$s.State
    startMode = [string]$s.StartMode
    path = [string]$s.PathName
    pid = if ($s.ProcessId) { [int]$s.ProcessId } else { 0 }
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
`.trim()

export async function services(): Promise<ServiceItem[]> {
  const rows = parseJson(await runPowerShell(SERVICE_SCRIPT))
  const items: ServiceItem[] = []

  for (const raw of rows) {
    const value = raw as Record<string, unknown> | null
    if (!value || typeof value.name !== 'string') continue
    const path = typeof value.path === 'string' ? value.path : ''
    items.push({
      name: value.name,
      display: typeof value.display === 'string' ? value.display : value.name,
      state: typeof value.state === 'string' ? value.state : 'Unknown',
      startMode: typeof value.startMode === 'string' ? value.startMode : 'Unknown',
      path,
      pid: Number(value.pid) || 0,
      /** 可执行文件不存在 → 这是个残留服务，值得标出来。 */
      missing: Boolean(path) && !pathExists(path)
    })
  }

  return items.sort((a, b) => {
    // 运行中的排前面，其次按显示名。
    const runningA = a.state === 'Running' ? 0 : 1
    const runningB = b.state === 'Running' ? 0 : 1
    if (runningA !== runningB) return runningA - runningB
    return a.display.localeCompare(b.display)
  })
}

/**
 * 从 `"C:\path\svc.exe" -arg` 这种字符串里取出可执行文件路径。
 *
 * 带引号和不带引号两种写法都有；不带引号时路径里可能有空格，
 * 只能按 `.exe` 截断。
 */
export function exePathOf(command: string): string | null {
  const text = command.trim()
  if (!text) return null

  const quoted = text.match(/^"([^"]+)"/)
  if (quoted) return quoted[1] ?? null

  const unquoted = text.match(/^(.+?\.exe)\b/i)
  if (unquoted) return unquoted[1] ?? null

  return null
}

function pathExists(path: string): boolean {
  const exe = exePathOf(path)
  if (!exe) return true
  try {
    return existsSync(exe)
  } catch {
    return true
  }
}

/* ---------- 启动项 ---------- */

const STARTUP_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$keys = @(
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run'
)
$rows = @()
foreach ($key in $keys) {
  $item = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue
  if (-not $item) { continue }
  foreach ($prop in $item.PSObject.Properties) {
    if ($prop.Name -like 'PS*') { continue }
    $rows += [pscustomobject]@{
      name = [string]$prop.Name
      command = [string]$prop.Value
      source = $key
    }
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
`.trim()

export async function startup(): Promise<StartupItem[]> {
  const rows = parseJson(await runPowerShell(STARTUP_SCRIPT))
  const items: StartupItem[] = []

  for (const raw of rows) {
    const value = raw as Record<string, unknown> | null
    if (!value || typeof value.name !== 'string') continue
    const command = typeof value.command === 'string' ? value.command : ''
    const exe = exePathOf(command)
    items.push({
      name: value.name,
      command,
      source: sourceLabel(typeof value.source === 'string' ? value.source : ''),
      /** 指向的文件不存在 → 卸载残留。这是这一页最重要的输出。 */
      missing: Boolean(exe) && !safeExists(exe ?? '')
    })
  }

  // 残留排最前面：那才是用户要处理的。
  return items.sort((a, b) => {
    if (a.missing !== b.missing) return a.missing ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

function safeExists(path: string): boolean {
  try {
    return existsSync(path)
  } catch {
    return true
  }
}

/** 有的卸载项把 InstallLocation 写成带引号的路径，不去掉会误判成目录不存在。 */
function barePath(path: string): string {
  const text = path.trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1)
  }
  return text
}

/** 把注册表长路径变成人能读的来源说明。 */
function sourceLabel(key: string): string {
  if (key.includes('WOW6432Node')) return 'HKLM Run（32 位）'
  if (key.startsWith('HKCU') && key.includes('RunOnce')) return 'HKCU RunOnce'
  if (key.startsWith('HKCU')) return 'HKCU Run'
  if (key.includes('RunOnce')) return 'HKLM RunOnce'
  return 'HKLM Run'
}

/* ---------- 计划任务 ---------- */

const TASK_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = foreach ($t in (Get-ScheduledTask -ErrorAction SilentlyContinue)) {
  $info = $null
  try { $info = Get-ScheduledTaskInfo -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop } catch { }
  [pscustomobject]@{
    name = [string]$t.TaskName
    path = [string]$t.TaskPath
    state = [string]$t.State
    author = [string]$t.Author
    lastRun = if ($info -and $info.LastRunTime) { [string]$info.LastRunTime } else { '' }
    lastResult = if ($info) { [int]$info.LastTaskResult } else { 0 }
    nextRun = if ($info -and $info.NextRunTime) { [string]$info.NextRunTime } else { '' }
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
`.trim()

export async function tasks(): Promise<ScheduledTask[]> {
  const rows = parseJson(await runPowerShell(TASK_SCRIPT))
  const items: ScheduledTask[] = []

  for (const raw of rows) {
    const value = raw as Record<string, unknown> | null
    if (!value || typeof value.name !== 'string') continue
    items.push({
      name: value.name,
      path: typeof value.path === 'string' ? value.path : '\\',
      state: typeof value.state === 'string' ? value.state : 'Unknown',
      author: typeof value.author === 'string' ? value.author : '',
      lastRun: typeof value.lastRun === 'string' ? value.lastRun : '',
      lastResult: Number(value.lastResult) || 0,
      nextRun: typeof value.nextRun === 'string' ? value.nextRun : ''
    })
  }

  // 上次运行失败的排前面。
  return items.sort((a, b) => {
    const failA = a.lastResult !== 0 && a.lastResult !== 267011 ? 0 : 1
    const failB = b.lastResult !== 0 && b.lastResult !== 267011 ? 0 : 1
    if (failA !== failB) return failA - failB
    return a.name.localeCompare(b.name)
  })
}

/* ---------- 已安装软件 ---------- */

const APPS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$keys = @(
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
$rows = @()
foreach ($key in $keys) {
  foreach ($item in (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue)) {
    if (-not $item.DisplayName) { continue }
    $id = ([string]$item.PSPath).Replace('Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE\\', 'HKLM:\\').Replace('Microsoft.PowerShell.Core\\Registry::HKEY_CURRENT_USER\\', 'HKCU:\\')
    $rows += [pscustomobject]@{
      id = $id
      name = [string]$item.DisplayName
      version = [string]$item.DisplayVersion
      publisher = [string]$item.Publisher
      installDate = [string]$item.InstallDate
      location = [string]$item.InstallLocation
      uninstall = [string]$item.UninstallString
      noRemove = [int]$item.NoRemove
      systemComponent = [int]$item.SystemComponent
    }
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
`.trim()

function canUninstallOf(value: Record<string, unknown>): boolean {
  if (registryFlagOn(value.noRemove) || registryFlagOn(value.systemComponent)) return false
  const uninstall = typeof value.uninstall === 'string' ? value.uninstall : ''
  return uninstallLaunchable(parseUninstallString(uninstall))
}

function appFromRow(value: Record<string, unknown>): InstalledApp | null {
  if (typeof value.name !== 'string' || !value.name) return null
  if (typeof value.id !== 'string' || !value.id) return null

  const location = barePath(typeof value.location === 'string' ? value.location : '')
  return {
    id: value.id,
    name: value.name,
    version: typeof value.version === 'string' ? value.version : '',
    publisher: typeof value.publisher === 'string' ? value.publisher : '',
    installDate: typeof value.installDate === 'string' ? value.installDate : '',
    location,
    /** 装了但目录已经不在 → 卸载残留。 */
    missing: Boolean(location) && !safeExists(location),
    canUninstall: canUninstallOf(value)
  }
}

export async function apps(): Promise<InstalledApp[]> {
  const rows = parseJson(await runPowerShell(APPS_SCRIPT))
  const chosen = new Map<string, InstalledApp>()

  for (const raw of rows) {
    const value = raw as Record<string, unknown> | null
    if (!value) continue
    const item = appFromRow(value)
    if (!item) continue

    // 同一个软件在 32/64 位注册表里各有一条很常见，按名字+版本去重。
    // 两条里优先留能卸载的那条，避免界面上看得到却卸不掉。
    const key = `${item.name}|${item.version}`.toLowerCase()
    const prev = chosen.get(key)
    if (!prev || (!prev.canUninstall && item.canUninstall)) {
      chosen.set(key, item)
    }
  }

  return [...chosen.values()].sort((a, b) => {
    if (a.missing !== b.missing) return a.missing ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

const READ_UNINSTALL_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$id = $env:TOOLSET_UNINSTALL_ID
if (-not $id) { throw '软件标识无效' }
$item = Get-ItemProperty -LiteralPath $id -ErrorAction Stop
[pscustomobject]@{
  name = [string]$item.DisplayName
  uninstall = [string]$item.UninstallString
  noRemove = [int]$item.NoRemove
  systemComponent = [int]$item.SystemComponent
} | ConvertTo-Json -Compress
`.trim()

/**
 * 用 ShellExecute 拉起卸载程序。
 *
 * Node 的 spawn 走 CreateProcess，遇到清单里写了 requireAdministrator 的
 * 卸载程序会直接 EACCES，UAC 也不会弹。Start-Process 走 ShellExecute，
 * 系统才能弹出管理员确认框。路径和参数走环境变量，不拼进脚本。
 */
const LAUNCH_UNINSTALL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$exe = $env:TOOLSET_UNINSTALL_EXE
if (-not $exe) { throw '卸载程序路径无效' }
$argList = @()
if ($env:TOOLSET_UNINSTALL_ARGS) {
  $parsed = ConvertFrom-Json -InputObject $env:TOOLSET_UNINSTALL_ARGS
  if ($parsed -is [System.Array]) { $argList = @($parsed) }
  elseif ($null -ne $parsed -and [string]$parsed) { $argList = @([string]$parsed) }
}
if ($argList.Count -gt 0) {
  Start-Process -FilePath $exe -ArgumentList $argList | Out-Null
} else {
  Start-Process -FilePath $exe | Out-Null
}
`.trim()

async function launchUninstaller(exe: string, args: string[]): Promise<void> {
  try {
    await runPowerShell(
      LAUNCH_UNINSTALL_SCRIPT,
      {
        TOOLSET_UNINSTALL_EXE: exe,
        TOOLSET_UNINSTALL_ARGS: JSON.stringify(args)
      },
      90000
    )
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    if (/取消|cancel/i.test(text)) {
      throw new Error('取消了管理员确认，卸载程序没有启动')
    }
    throw new Error(`无法启动卸载程序：${text.split(/\r?\n/)[0] ?? text}`)
  }
}

/**
 * 启动该软件自己的卸载程序。
 *
 * 只接受列表里给出的注册表 id。命令从注册表重读，不信任页面传来的字符串。
 * 启动后立刻返回：卸载界面是交互式的，等它结束会把 IPC 卡住。
 * 拉起过程走 ShellExecute，好让需要管理员的卸载程序弹出 UAC。
 */
export async function uninstallApp(id: unknown): Promise<void> {
  const key = assertUninstallId(id)
  const raw = (await runPowerShell(READ_UNINSTALL_SCRIPT, { TOOLSET_UNINSTALL_ID: key })).trim()
  if (!raw) throw new Error('找不到这个软件')

  let parsedRow: unknown
  try {
    parsedRow = JSON.parse(raw) as unknown
  } catch {
    throw new Error('找不到这个软件')
  }

  const value = parsedRow as Record<string, unknown> | null
  if (!value) throw new Error('找不到这个软件')
  if (registryFlagOn(value.noRemove) || registryFlagOn(value.systemComponent)) {
    throw new Error('这个软件不允许从这里卸载')
  }

  const uninstall = typeof value.uninstall === 'string' ? value.uninstall : ''
  const command = parseUninstallString(uninstall)
  if (!command || !uninstallLaunchable(command)) {
    throw new Error('这个软件没有可用的卸载程序')
  }

  const exe =
    isMsiExec(command.exe) && !command.exe.includes('\\') && !command.exe.includes('/')
      ? 'msiexec.exe'
      : command.exe

  await launchUninstaller(exe, command.args)
}
