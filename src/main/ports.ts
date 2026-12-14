import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { PortProcess } from '../shared/contract'

const execFileAsync = promisify(execFile)

const LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$conns = Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -gt 0 }
$procs = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[[int]$_.Id] = $_ }
$rows = foreach ($group in ($conns | Group-Object OwningProcess)) {
  $procId = [int]$group.Name
  $proc = $procs[$procId]
  $name = ''
  $exe = ''
  if ($proc) {
    $name = [string]$proc.ProcessName
    try { $exe = [string]$proc.Path } catch { $exe = '' }
  }
  [pscustomobject]@{
    pid = $procId
    name = $name
    exePath = $exe
    addresses = @($group.Group | ForEach-Object { [string]$_.LocalAddress } | Sort-Object -Unique)
    ports = @($group.Group | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
`.trim()

const KILL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$target = [int]$env:TOOLSET_PID
Stop-Process -Id $target -Force
`.trim()

export function assertPid(pid: unknown): asserts pid is number {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw new Error('PID 必须是正整数')
  }
}

function readError(error: unknown): Error {
  const stderr = (error as { stderr?: string }).stderr
  const text = typeof stderr === 'string' ? stderr.trim() : ''
  return new Error(text || (error instanceof Error ? error.message : 'PowerShell 调用失败'))
}

async function runPowerShell(script: string, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env: env ?? process.env }
    )
    return stdout
  } catch (error) {
    throw readError(error)
  }
}

function normalizeRow(raw: unknown): PortProcess | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const pid = Number(value.pid)
  if (!Number.isInteger(pid) || pid <= 0) return null
  const toNumbers = (input: unknown): number[] =>
    (Array.isArray(input) ? input : [input])
      .map((item) => Number(item))
      .filter((item) => Number.isInteger(item) && item > 0)
  const toTexts = (input: unknown): string[] =>
    (Array.isArray(input) ? input : [input]).map((item) => String(item ?? '')).filter(Boolean)

  return {
    pid,
    name: typeof value.name === 'string' && value.name ? value.name : '未知进程',
    exePath: typeof value.exePath === 'string' ? value.exePath : '',
    addresses: toTexts(value.addresses),
    ports: toNumbers(value.ports)
  }
}

export async function listListeningPorts(): Promise<PortProcess[]> {
  const raw = (await runPowerShell(LIST_SCRIPT)).trim()
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('无法解析 PowerShell 返回的端口列表')
  }
  const items = Array.isArray(parsed) ? parsed : [parsed]
  return items
    .map(normalizeRow)
    .filter((row): row is PortProcess => row !== null)
    .sort((a, b) => (a.ports[0] ?? 0) - (b.ports[0] ?? 0))
}

export async function killProcess(pid: number): Promise<void> {
  assertPid(pid)
  await runPowerShell(KILL_SCRIPT, { ...process.env, TOOLSET_PID: String(pid) })
}
