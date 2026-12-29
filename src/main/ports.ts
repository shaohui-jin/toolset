import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  KillMode,
  KillOutcome,
  KillTarget,
  KillTargetKind,
  KillTargetProcess,
  PortProcess,
  ProcessTreeNode
} from '../shared/contract'
import {
  buildProcessTree,
  countDescendants,
  ownerOf,
  redactCommandLine,
  subtreePids,
  type FlatProcess
} from './process-tree.ts'

const execFileAsync = promisify(execFile)

/**
 * 查询解析：一个输入框同时支持端口、PID、进程名，对应 taskkill 的 /pid 与 /im。
 *
 * 纯数字有歧义（5137 既可能是端口也可能是 PID），这里不猜死：先记成 auto，
 * 由 resolveKill 先按端口查，没命中再按 PID。想明确指定就加前缀。
 */
export type ParsedQuery =
  | { kind: 'pid'; pid: number }
  | { kind: 'port'; port: number }
  | { kind: 'name'; name: string }
  | { kind: 'auto'; value: number }
  | { kind: 'invalid'; reason: string }

/**
 * 进程名白名单。只允许字母数字和空格、点、下划线、中横线：
 * 挡住路径、命令片段、分号、引号，避免把别的东西当名字传下去。
 * 允许 Unicode 字母，中文进程名（如微信）也能用。
 */
const NAME_OK = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u

const MAX_PORT = 65535

export function parseKillQuery(raw: string): ParsedQuery {
  const text = String(raw ?? '').trim()
  if (!text) return { kind: 'invalid', reason: '请输入端口、PID 或进程名' }

  // 允许前缀后面为空，这样 `pid:` 能给出「前缀后面没有内容」而不是「名字不合法」。
  const prefixed = text.match(/^(pid|port|name)\s*[:：]\s*(.*)$/i)
  if (prefixed) {
    const key = prefixed[1].toLowerCase()
    const value = prefixed[2].trim()
    if (!value) return { kind: 'invalid', reason: '前缀后面没有内容' }
    if (key === 'name') return parseName(value)
    const num = Number(value)
    if (!Number.isInteger(num) || num <= 0) {
      return { kind: 'invalid', reason: `${key === 'pid' ? 'PID' : '端口'} 必须是正整数` }
    }
    if (key === 'port' && num > MAX_PORT) {
      return { kind: 'invalid', reason: `端口不能超过 ${MAX_PORT}` }
    }
    return key === 'pid' ? { kind: 'pid', pid: num } : { kind: 'port', port: num }
  }

  // 像数字但不是正整数（1.5、-5、+3）直接拒绝，别落到进程名分支。
  if (/^[+-]?\d*\.\d+$/.test(text) || /^[+-]\d+$/.test(text)) {
    return { kind: 'invalid', reason: '数字必须是正整数；要按进程名结束请写 name:前缀' }
  }

  if (/^\d+$/.test(text)) {
    const num = Number(text)
    if (!Number.isSafeInteger(num) || num <= 0) {
      return { kind: 'invalid', reason: '数字必须是正整数' }
    }
    // 端口最大 65535，超过就只可能是 PID。
    return num > MAX_PORT ? { kind: 'pid', pid: num } : { kind: 'auto', value: num }
  }

  return parseName(text)
}

function parseName(value: string): ParsedQuery {
  const name = value.replace(/\.exe$/i, '').trim()
  if (!NAME_OK.test(name)) {
    return { kind: 'invalid', reason: '进程名只能是字母、数字、空格和 . _ -，不要带路径' }
  }
  return { kind: 'name', name }
}

const LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$conns = Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -gt 0 }
$procs = @{}
$counts = @{}
foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) {
  $procs[[int]$p.Id] = $p
  # 同名进程计数：chrome 一个窗口背后有几十个进程，按名结束前要让人知道会牵动多少。
  $key = ([string]$p.ProcessName).ToLower()
  if ($counts.ContainsKey($key)) { $counts[$key] = $counts[$key] + 1 } else { $counts[$key] = 1 }
}

# 父子关系与命令行只能从 CIM 拿。一次取全量：
# 按 PID 逐个查会变成几百次 WMI 往返，页面上要等十几秒。
# 取不到不是错误（权限受限时 CommandLine 会是空的），照样往下走。
$cim = @{}
try {
  foreach ($item in (Get-CimInstance Win32_Process -ErrorAction Stop)) {
    $cim[[int]$item.ProcessId] = $item
  }
} catch {
  $cim = @{}
}

$rows = foreach ($group in ($conns | Group-Object OwningProcess)) {
  $procId = [int]$group.Name
  $proc = $procs[$procId]
  $name = ''
  $exe = ''
  if ($proc) {
    $name = [string]$proc.ProcessName
    try { $exe = [string]$proc.Path } catch { $exe = '' }
  }
  $parent = $null
  $cmd = ''
  $info = $cim[$procId]
  if ($info) {
    if ($info.ParentProcessId -gt 0) { $parent = [int]$info.ParentProcessId }
    if ($info.CommandLine) { $cmd = [string]$info.CommandLine }
  }
  [pscustomobject]@{
    pid = $procId
    name = $name
    exePath = $exe
    parentPid = $parent
    commandLine = $cmd
    sameNameCount = if ($name) { [int]$counts[$name.ToLower()] } else { 0 }
    addresses = @($group.Group | ForEach-Object { [string]$_.LocalAddress } | Sort-Object -Unique)
    ports = @($group.Group | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
`.trim()

/**
 * 整机进程表，用于建树。
 *
 * 单独一条脚本而不是塞进 LIST_SCRIPT：端口页默认只看列表，
 * 切到树视图才需要全量进程（几百条，多花一秒）。只在需要时付这个代价。
 */
const PROCESS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = foreach ($item in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
  $parent = $null
  if ($item.ParentProcessId -gt 0) { $parent = [int]$item.ParentProcessId }
  [pscustomobject]@{
    pid = [int]$item.ProcessId
    parentPid = $parent
    name = [string]$item.Name
    exePath = [string]$item.ExecutablePath
    commandLine = [string]$item.CommandLine
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
`.trim()

/**
 * 结束进程。进程名由这里的 PID 反查得到，页面只传 PID 和范围，不传任何字符串。
 *
 * 已知的失败（PID 不存在、命中保护名单）不用 throw：PowerShell 抛异常的 stderr 会带上
 * 「所在位置 行:27 字符: 3」这类定位信息，剥不干净。改成统一输出 JSON，由 TS 侧判断。
 *
 * 逐个 try/catch：all-by-name 一次可能几十个进程，其中一个被系统拒绝（比如提权进程）
 * 不应该让整批中断。
 */
const KILL_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$target = [int]$env:TOOLSET_PID
$mode = [string]$env:TOOLSET_MODE
$self = 0
if ($env:TOOLSET_SELF) { $self = [int]$env:TOOLSET_SELF }

function Fail([string]$reason) {
  [pscustomobject]@{
    ok = $false
    name = ''
    mode = $mode
    killed = 0
    vanished = 0
    failed = @()
    error = $reason
  } | ConvertTo-Json -Depth 3 -Compress
  exit 0
}

$proc = Get-Process -Id $target -ErrorAction SilentlyContinue
if (-not $proc) {
  Fail "PID $target 已经不存在了，可能刚被关掉。刷新后再试。"
}
$name = [string]$proc.ProcessName

$blocked = @()
if ($env:TOOLSET_BLOCKED) {
  $blocked = @($env:TOOLSET_BLOCKED.Split(',') | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
}

if ($mode -eq 'single') {
  try {
    Stop-Process -Id $target -Force -ErrorAction Stop
  } catch {
    Fail (([string]$_.Exception.Message) -replace '\\s+', ' ').Trim()
  }
  [pscustomobject]@{
    ok = $true; name = $name; mode = 'single'; killed = 1; vanished = 0; failed = @(); error = ''
  } | ConvertTo-Json -Depth 3 -Compress
  exit 0
}

if ($blocked -contains $name.ToLower()) {
  Fail "「$name」是系统关键进程，不允许按进程名批量结束。要动它请只结束这一个 PID。"
}

$targets = @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { [int]$_.Id -ne $self })
$killed = 0
$vanished = 0
$failed = @()
foreach ($p in $targets) {
  $procId = [int]$p.Id
  try {
    Stop-Process -Id $procId -Force -ErrorAction Stop
    $killed = $killed + 1
  } catch {
    # 结束失败后再确认一次：主进程先倒下时，子进程会跟着自己退出。
    # 这时 Stop-Process 报「找不到进程」并不是失败，只是它已经没了。
    if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) {
      $vanished = $vanished + 1
      continue
    }
    $text = ([string]$_.Exception.Message) -replace '\\s+', ' '
    $failed += [pscustomobject]@{ pid = $procId; error = $text.Trim() }
  }
}

[pscustomobject]@{
  ok = $true
  name = $name
  mode = 'all-by-name'
  killed = $killed
  vanished = $vanished
  failed = @($failed)
  error = ''
} | ConvertTo-Json -Depth 3 -Compress
`.trim()

/**
 * 查一个结束目标下有哪些进程。页面只传解析结果里的 kind 与值，进程名不直接拼进命令：
 * name 模式下这里再取一次真实进程名做精确匹配（忽略大小写）。
 *
 * auto 是纯数字那种有歧义的输入：同一次调用里先查端口、再查 PID。
 * 拆成两次 PowerShell 会多花两秒多（每次启动 PowerShell 约 1.5 秒），体感差别明显。
 *
 * 输出 JSON：{ ok, kind, processes: [{ pid, name, exePath, ports, listening }], note }
 */
const RESOLVE_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$kind = [string]$env:TOOLSET_KIND
$value = [string]$env:TOOLSET_VALUE
$self = 0
if ($env:TOOLSET_SELF) { $self = [int]$env:TOOLSET_SELF }

function Done($items, [string]$note) {
  [pscustomobject]@{
    ok = $true
    kind = $kind
    processes = @($items)
    note = $note
  } | ConvertTo-Json -Depth 4 -Compress
  exit 0
}

# 监听端口表：PID -> 端口数组，用于给每个进程标注 listening。
$portMap = @{}
$conns = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 0 })
foreach ($group in ($conns | Group-Object OwningProcess)) {
  $portMap[[int]$group.Name] = @($group.Group | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
}

function Describe($procs) {
  $out = @()
  foreach ($p in $procs) {
    $procId = [int]$p.Id
    $ports = @()
    if ($portMap.ContainsKey($procId)) { $ports = $portMap[$procId] }
    $exe = ''
    try { $exe = [string]$p.Path } catch { $exe = '' }
    $out += [pscustomobject]@{
      pid = $procId
      name = [string]$p.ProcessName
      exePath = $exe
      ports = @($ports)
      listening = ($ports.Count -gt 0)
    }
  }
  return $out
}

if ($kind -eq 'auto') {
  $num = [int]$value
  $pids = @()
  if ($portMap.Count -gt 0) {
    foreach ($key in $portMap.Keys) {
      if ($portMap[$key] -contains $num) { $pids += [int]$key }
    }
  }
  if ($pids.Count -gt 0) {
    $kind = 'port'
    $procs = @($pids | ForEach-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    Done (Describe $procs) ''
  }
  $byPid = Get-Process -Id $num -ErrorAction SilentlyContinue
  if ($byPid) {
    $kind = 'pid'
    Done (Describe @($byPid)) ''
  }
  Done @() "$num 既不是监听端口，也不是存在的 PID。"
}

if ($kind -eq 'pid') {
  $target = [int]$value
  $proc = Get-Process -Id $target -ErrorAction SilentlyContinue
  if (-not $proc) { Done @() "PID $target 不存在，可能刚被关掉。" }
  Done (Describe @($proc)) ''
}

if ($kind -eq 'port') {
  $port = [int]$value
  $pids = @()
  if ($portMap.Count -gt 0) {
    foreach ($key in $portMap.Keys) {
      if ($portMap[$key] -contains $port) { $pids += [int]$key }
    }
  }
  if ($pids.Count -eq 0) { Done @() "没有进程在监听端口 $port。" }
  $procs = @($pids | ForEach-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
  Done (Describe $procs) ''
}

# name：本机全部同名进程，不管有没有监听端口，等价 taskkill /f /im。
$needle = $value.ToLower()
$matched = @(Get-Process -ErrorAction SilentlyContinue |
  Where-Object { ([string]$_.ProcessName).ToLower() -eq $needle -and [int]$_.Id -ne $self })
if ($matched.Count -eq 0) { Done @() "本机没有名为 $value 的进程。" }
Done (Describe $matched) ''
`.trim()

/** 按 PID 列表批量结束。PID 在主进程侧已校验为整数，这里只做数字解析。 */
const KILL_LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$self = 0
if ($env:TOOLSET_SELF) { $self = [int]$env:TOOLSET_SELF }
$targets = @()
if ($env:TOOLSET_PIDS) {
  $targets = @($env:TOOLSET_PIDS.Split(',') | ForEach-Object { [int]$_.Trim() } | Where-Object { $_ -gt 0 -and $_ -ne $self })
}

$killed = 0
$vanished = 0
$failed = @()
$names = @()
foreach ($procId in $targets) {
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($proc) { $names += [string]$proc.ProcessName }
  try {
    Stop-Process -Id $procId -Force -ErrorAction Stop
    $killed = $killed + 1
  } catch {
    # 同 KILL_SCRIPT：进程在轮到自己之前已经退出，不算失败。
    if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) {
      $vanished = $vanished + 1
      continue
    }
    $text = ([string]$_.Exception.Message) -replace '\\s+', ' '
    $failed += [pscustomobject]@{ pid = $procId; error = $text.Trim() }
  }
}

$label = ''
if ($names.Count -gt 0) { $label = [string]($names | Select-Object -Unique | Select-Object -First 1) }

[pscustomobject]@{
  ok = $true
  name = $label
  mode = 'query'
  killed = $killed
  vanished = $vanished
  failed = @($failed)
  error = ''
} | ConvertTo-Json -Depth 3 -Compress
`.trim()

/**
 * 系统关键进程。只挡「按进程名批量结束」：一个 svchost 背后有几十上百个进程，
 * 批量清掉会直接让系统崩。单个 PID 仍允许尝试（权限不够时照旧回系统原文）。
 */
const BLOCKED_NAMES = [
  'system',
  'idle',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'svchost',
  'dwm',
  'explorer'
]

/**
 * 行内按钮只允许这两种范围。`query` 是输入框那条路的模式，由 killByQuery 内部使用：
 * 它走的是 KILL_LIST_SCRIPT（按 PID 列表），而不是 KILL_SCRIPT。
 * 如果把 `query` 放进白名单，killProcess(pid,'query') 会在 KILL_SCRIPT 里
 * 匹配不到 'single' 分支，直接落到 all-by-name —— 语义变成「结束该进程名的全部进程」。
 */
const KILL_MODES: KillMode[] = ['single', 'all-by-name']

export function assertPid(pid: unknown): asserts pid is number {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw new Error('PID 必须是正整数')
  }
}

export function assertKillMode(mode: unknown): asserts mode is 'single' | 'all-by-name' {
  if (typeof mode !== 'string' || !KILL_MODES.includes(mode as KillMode)) {
    throw new Error('结束范围只能是单个进程或全部同名进程')
  }
}
export function isBlockedName(name: string): boolean {
  return BLOCKED_NAMES.includes(name.trim().toLowerCase())
}

/**
 * 从 PowerShell 的 stderr 里取人看得懂的那一行。
 *
 * 抛出异常时 stderr 除了消息本身，还跟着「所在位置 行:27 字符: 3」「+ CategoryInfo」
 * 这类定位信息，直接显示给用户全是干扰。这里滤掉这些行，只留第一条有效消息。
 */
const PS_NOISE = /(所在位置|^\s*\+|CategoryInfo|FullyQualifiedErrorId|^At line|^\s*$)/i

function readError(error: unknown): Error {
  const stderr = (error as { stderr?: string }).stderr
  if (typeof stderr === 'string' && stderr.trim()) {
    const lines = stderr.split(/\r?\n/).map((line) => line.trim())
    const message = lines.find((line) => line && !PS_NOISE.test(line))
    if (message) return new Error(message)
    return new Error(stderr.trim())
  }
  return new Error(error instanceof Error ? error.message : 'PowerShell 调用失败')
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
  const sameNameCount = Number(value.sameNameCount)

  return {
    pid,
    name: typeof value.name === 'string' && value.name ? value.name : '未知进程',
    exePath: typeof value.exePath === 'string' ? value.exePath : '',
    addresses: toTexts(value.addresses),
    ports: toNumbers(value.ports),
    sameNameCount: Number.isInteger(sameNameCount) && sameNameCount > 0 ? sameNameCount : 1,
    parentPid: toPid(value.parentPid),
    commandLine: redactCommandLine(typeof value.commandLine === 'string' ? value.commandLine : ''),
    // ownerProject 不在这里定：它依赖项目清单，由 portTree() 统一补。
    ownerProject: null
  }
}

/** PID 字段的宽松解析：取不到或非法一律 null，不编造 0。 */
function toPid(input: unknown): number | null {
  const value = Number(input)
  return Number.isInteger(value) && value > 0 ? value : null
}

/**
 * 监听端口列表 + 项目归属。
 *
 * 列表视图也用这份：命令行里带某个项目目录的进程会标上 ownerProject。
 * 只读项目清单，不扫盘。
 */
export async function listListeningPortsWithOwners(
  projects: string[] = []
): Promise<PortProcess[]> {
  const list = await listListeningPorts()
  for (const item of list) {
    item.ownerProject = ownerOf(item.commandLine, projects)
  }
  return list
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

/** 解析结束脚本的输出。PowerShell 单个对象和数组的 JSON 形态不同，这里都兜住。 */
export function normalizeOutcome(raw: string): KillOutcome {
  const text = raw.trim()
  if (!text) throw new Error('结束进程没有返回结果')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('无法解析结束进程的返回结果')
  }
  const value = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined
  if (!value || typeof value !== 'object') throw new Error('结束进程没有返回结果')

  if (value.ok === false) {
    throw new Error(typeof value.error === 'string' && value.error ? value.error : '结束进程失败')
  }

  const failedRaw = Array.isArray(value.failed) ? value.failed : []
  const failed = failedRaw
    .map((item) => {
      const entry = item as Record<string, unknown>
      const pid = Number(entry.pid)
      return {
        pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
        error: typeof entry.error === 'string' ? entry.error : '未知原因'
      }
    })
    .filter((item) => item.pid > 0)

  const killed = Number(value.killed)
  const vanished = Number(value.vanished)
  const rawMode = value.mode
  return {
    name: typeof value.name === 'string' ? value.name : '',
    mode:
      rawMode === 'all-by-name'
        ? 'all-by-name'
        : rawMode === 'query'
          ? 'query'
          : rawMode === 'tree'
            ? 'tree'
            : 'single',
    killed: Number.isInteger(killed) && killed >= 0 ? killed : 0,
    vanished: Number.isInteger(vanished) && vanished >= 0 ? vanished : 0,
    failed
  }
}

export async function killProcess(pid: number, mode: KillMode): Promise<KillOutcome> {
  assertPid(pid)
  assertKillMode(mode)
  const output = await runPowerShell(KILL_SCRIPT, {
    ...process.env,
    TOOLSET_PID: String(pid),
    TOOLSET_MODE: mode,
    TOOLSET_SELF: String(process.pid),
    TOOLSET_BLOCKED: BLOCKED_NAMES.join(',')
  })
  return normalizeOutcome(output)
}

/** 解析 PowerShell 返回的目标清单。字段逐个校验，坏数据直接丢掉而不是带进界面。 */
export function normalizeTarget(raw: string, parsed: ParsedQuery): KillTarget {
  const empty = (note: string | null, label = ''): KillTarget => ({
    kind: null,
    label,
    processes: [],
    blocked: null,
    note
  })

  if (parsed.kind === 'invalid') return empty(parsed.reason)

  const text = String(raw ?? '').trim()
  if (!text) return empty('没有查到目标进程')

  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return empty('无法解析查询结果')
  }
  const value = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined
  if (!value || typeof value !== 'object') return empty('没有查到目标进程')

  const rawList = Array.isArray(value.processes) ? value.processes : []
  const toNumbers = (input: unknown): number[] =>
    (Array.isArray(input) ? input : [input])
      .map((item) => Number(item))
      .filter((item) => Number.isInteger(item) && item > 0)

  const processes: KillTargetProcess[] = rawList
    .map((item) => {
      const entry = item as Record<string, unknown>
      const pid = Number(entry.pid)
      if (!Number.isInteger(pid) || pid <= 0) return null
      const ports = toNumbers(entry.ports)
      const descendants = Number(entry.descendants)
      return {
        pid,
        name: typeof entry.name === 'string' ? entry.name : '',
        exePath: typeof entry.exePath === 'string' ? entry.exePath : '',
        ports,
        listening: ports.length > 0,
        descendants: Number.isInteger(descendants) && descendants > 0 ? descendants : 0
      }
    })
    .filter((item): item is KillTargetProcess => item !== null)
    .sort((a, b) => a.pid - b.pid)

  const kind = (value.kind as KillTargetKind | undefined) ?? null
  const note = typeof value.note === 'string' && value.note ? value.note : null

  if (processes.length === 0) return empty(note ?? '没有查到目标进程', labelFor(parsed, kind))

  // 保护名单只作用于按名字批量结束：单个 PID 仍可尝试，权限不够会回系统原文。
  let blocked: string | null = null
  if (kind === 'name') {
    const hit = processes.find((item) => isBlockedName(item.name))
    if (hit) {
      blocked = `「${hit.name}」是系统关键进程，不允许按进程名批量结束。要动它请用 pid: 指定单个进程。`
    }
  }

  return { kind, label: labelFor(parsed, kind), processes, blocked, note }
}

/**
 * 标题文案。auto 输入要按「实际查到了什么」来写：`5173` 若最终是 PID 命中，
 * 就不能标成「按端口」。
 */
function labelFor(parsed: ParsedQuery, resolved: KillTargetKind | null): string {
  switch (parsed.kind) {
    case 'pid':
      return `按 PID ${parsed.pid}`
    case 'port':
      return `按端口 ${parsed.port}`
    case 'name':
      return `按进程名 ${parsed.name}`
    case 'auto':
      if (resolved === 'pid') return `按 PID ${parsed.value}`
      if (resolved === 'port') return `按端口 ${parsed.value}`
      return `按端口或 PID ${parsed.value}`
    default:
      return ''
  }
}

/**
 * 把查询解析成「将要结束哪些进程」。纯数字先按端口查，没命中再按 PID 查，
 * 因为这是端口页，`5173` 更可能指端口，而两种解释最终往往落到同一个进程。
 */
export async function resolveKill(query: string): Promise<KillTarget> {
  const parsed = parseKillQuery(query)
  if (parsed.kind === 'invalid') return normalizeTarget('', parsed)

  const run = async (kind: KillTargetKind | 'auto', value: string): Promise<string> =>
    runPowerShell(RESOLVE_SCRIPT, {
      ...process.env,
      TOOLSET_KIND: kind,
      TOOLSET_VALUE: value,
      TOOLSET_SELF: String(process.pid)
    })

  // auto 在同一次 PowerShell 里先端口后 PID，省掉第二次启动开销。
  if (parsed.kind === 'auto') {
    return normalizeTarget(await run('auto', String(parsed.value)), parsed)
  }

  const kind = parsed.kind
  const value =
    kind === 'pid' ? String(parsed.pid) : kind === 'port' ? String(parsed.port) : parsed.name
  return normalizeTarget(await run(kind, value), parsed)
}

/**
 * 按查询结束。执行前会重新解析一次：用户看到预览到点确认之间，目标进程可能已经变了。
 * 这里只结束「预览里出现过的 PID」，不按名字重新展开，避免确认之后又冒出新的同名进程。
 */
export async function killByQuery(query: string, expected?: number[]): Promise<KillOutcome> {
  const target = await resolveKill(query)
  if (target.note) throw new Error(target.note)
  if (target.blocked) throw new Error(target.blocked)

  const allowed = new Set(target.processes.map((item) => item.pid))
  const wanted = (expected && expected.length > 0 ? expected : [...allowed]).filter(
    (pid) => Number.isInteger(pid) && pid > 0 && allowed.has(pid)
  )
  if (wanted.length === 0) throw new Error('要结束的进程已经不在了，刷新后再试。')

  const output = await runPowerShell(KILL_LIST_SCRIPT, {
    ...process.env,
    TOOLSET_PIDS: wanted.join(','),
    TOOLSET_SELF: String(process.pid)
  })
  return normalizeOutcome(output)
}

/**
 * 整机进程表。只给树视图用，切过去时才拉。
 *
 * 解析失败不抛错：进程表拿不到只影响「链路能不能显示」，
 * 端口列表本身还是能用的，不该因此让整页报错。
 */
export async function listProcesses(): Promise<FlatProcess[]> {
  const raw = (await runPowerShell(PROCESS_SCRIPT)).trim()
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const items = Array.isArray(parsed) ? parsed : [parsed]
  const out: FlatProcess[] = []
  for (const item of items) {
    const value = item as Record<string, unknown> | null
    if (!value) continue
    const pid = Number(value.pid)
    if (!Number.isInteger(pid) || pid <= 0) continue
    out.push({
      pid,
      parentPid: toPid(value.parentPid),
      name: typeof value.name === 'string' ? value.name : '',
      exePath: typeof value.exePath === 'string' ? value.exePath : '',
      commandLine: typeof value.commandLine === 'string' ? value.commandLine : ''
    })
  }
  return out
}

/**
 * 端口页的树视图。
 *
 * 监听端口那份数据本来就要取（列表视图用），这里只多取一次全量进程表。
 * projects 由调用方注入，避免 ports.ts 反过来依赖 projects.ts 的存储。
 */
export async function portTree(projects: string[] = []): Promise<ProcessTreeNode[]> {
  /*
   * 串行而不是并行。
   *
   * 两个 powershell.exe 同时启动在 Windows 上会互相拖慢（实测并行反而更久），
   * 而且 LIST_SCRIPT 自己内部也查了一次 CIM，两个进程同时打 WMI 容易有一个超时。
   * 这里先拿监听列表（列表视图本来就要它），再补进程表。
   */
  const listening = await listListeningPorts()
  const flat = await listProcesses()

  // 命令行里带路径的，顺手标出归属项目。
  for (const item of listening) {
    item.ownerProject = ownerOf(item.commandLine, projects)
  }

  return buildProcessTree(listening, flat, projects)
}

/**
 * 结束整棵子树。
 *
 * 和 killByQuery 的区别：这里必须重新取一次树，不能信页面传下来的 PID 列表。
 * 从预览到点确认之间，`pnpm → node → esbuild` 这条链完全可能已经变了；
 * 用旧列表去杀，要么漏掉新起来的子进程，要么对着已经复用的 PID 下手。
 *
 * 顺序由 subtreePids 保证：深的先、浅的后。反过来会留下孤儿进程继续占着端口。
 */
export async function killTree(pid: number): Promise<KillOutcome> {
  assertPid(pid)

  const tree = await portTree()
  const pids = subtreePids(tree, pid)

  // 只结束「树里确实存在、且不是保护进程」的那些。保护名单在子树模式下也生效：
  // 结束一个 svchost 的子进程可能把整个系统带下水。
  const flat = new Map<number, ProcessTreeNode>()
  const index = (nodes: ProcessTreeNode[]): void => {
    for (const node of nodes) {
      flat.set(node.pid, node)
      index(node.children)
    }
  }
  index(tree)

  const safe = pids.filter((item) => {
    const node = flat.get(item)
    if (!node) return false
    return !isBlockedName(node.name)
  })
  if (safe.length === 0) {
    const blocked = flat.get(pid)
    throw new Error(
      blocked
        ? `「${blocked.name}」是系统关键进程，不允许结束。`
        : '这个进程已经不在了，刷新后再试。'
    )
  }

  const output = await runPowerShell(KILL_LIST_SCRIPT, {
    ...process.env,
    TOOLSET_PIDS: safe.join(','),
    TOOLSET_SELF: String(process.pid)
  })
  const outcome = normalizeOutcome(output)
  return { ...outcome, mode: 'tree' }
}

/**
 * 子树预览：给出「会带走几个进程」，让用户点确认之前心里有数。
 *
 * 只读。页面拿到它之后渲染「结束整棵子树（含 N 个后代）」。
 */
export async function treePreview(pid: number): Promise<{ pid: number; total: number }> {
  assertPid(pid)
  const tree = await portTree()
  const index = new Map<number, ProcessTreeNode>()
  const walk = (nodes: ProcessTreeNode[]): void => {
    for (const node of nodes) {
      index.set(node.pid, node)
      walk(node.children)
    }
  }
  walk(tree)
  const node = index.get(pid)
  return { pid, total: node ? 1 + countDescendants(node) : 1 }
}

/**
 * 查一个 PID 的启动链路与子树规模。
 *
 * 给磁盘页的占用检测用：只报「node（PID 4212）」不够，
 * 用户结束它之后 pnpm 会立刻再拉一个起来。看到 `pnpm → node` 才知道该动哪个。
 *
 * 链路取从最上层祖先到自己的名字序列。找不到时返回 null，
 * 由调用方退回「只有 PID」的展示。
 */
export async function pidChain(pid: number): Promise<{ chain: string[]; subtree: number } | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null

  /*
   * 用整机进程表而不是端口树：占用文件的进程多半不监听端口
   * （编译器、打包器、资源管理器），portTree 会把它剪掉。
   */
  const flat = await listProcesses()
  const byPid = new Map<number, (typeof flat)[number]>()
  for (const item of flat) byPid.set(item.pid, item)

  const self = byPid.get(pid)
  if (!self) return null

  // 往上找祖先，最多 32 层：PID 复用能拼出很长的假链。
  const chain: string[] = []
  let cursor: number | null = pid
  let depth = 0
  while (cursor !== null && cursor > 0 && depth < 32) {
    const node = byPid.get(cursor)
    if (!node) break
    chain.unshift(node.name)
    cursor = node.parentPid
    depth += 1
  }

  /*
   * 子树规模：从自己往下数。
   *
   * 不用递归建整棵树，只按 parentPid 做一次广度遍历 ——
   * 这里只需要数量，不需要结构。
   */
  const childrenOf = new Map<number, number[]>()
  for (const item of flat) {
    if (item.parentPid === null) continue
    const list = childrenOf.get(item.parentPid) ?? []
    list.push(item.pid)
    childrenOf.set(item.parentPid, list)
  }

  let subtree = 0
  const queue = [pid]
  const seen = new Set<number>()
  while (queue.length > 0) {
    const current = queue.shift()!
    if (seen.has(current)) continue
    seen.add(current)
    subtree += 1
    for (const child of childrenOf.get(current) ?? []) queue.push(child)
  }

  return { chain, subtree }
}
