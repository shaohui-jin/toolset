import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import type { InstalledApp, ScheduledTask, ServiceItem, StartupItem } from '../shared/contract'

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

async function runPowerShell(script: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', timeout: 60000 }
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
    $rows += [pscustomobject]@{
      name = [string]$item.DisplayName
      version = [string]$item.DisplayVersion
      publisher = [string]$item.Publisher
      installDate = [string]$item.InstallDate
      location = [string]$item.InstallLocation
      uninstall = [string]$item.UninstallString
    }
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
`.trim()

export async function apps(): Promise<InstalledApp[]> {
  const rows = parseJson(await runPowerShell(APPS_SCRIPT))
  const items: InstalledApp[] = []
  const seen = new Set<string>()

  for (const raw of rows) {
    const value = raw as Record<string, unknown> | null
    if (!value || typeof value.name !== 'string' || !value.name) continue

    // 同一个软件在 32/64 位注册表里各有一条很常见，按名字+版本去重。
    const version = typeof value.version === 'string' ? value.version : ''
    const key = `${value.name}|${version}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const location = typeof value.location === 'string' ? value.location : ''
    items.push({
      name: value.name,
      version,
      publisher: typeof value.publisher === 'string' ? value.publisher : '',
      installDate: typeof value.installDate === 'string' ? value.installDate : '',
      location,
      /** 装了但目录已经不在 → 卸载残留。 */
      missing: Boolean(location) && !safeExists(location)
    })
  }

  return items.sort((a, b) => {
    if (a.missing !== b.missing) return a.missing ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}
