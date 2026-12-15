import { app } from 'electron'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { HostsApplyResult, HostsProfile, HostsSnapshot } from '../shared/contract'

/**
 * hosts 速查与切换。
 *
 * 只动自己那一段托管块，块外内容一个字都不碰。这是硬约束：
 * hosts 是系统级文件，用户可能在里面写过公司内网映射、别的工具的屏蔽规则，
 * 覆盖它等于破坏用户环境。
 *
 * 写入需要管理员权限（hosts 在 System32 下），所以走 UAC：
 * 先把要写的完整内容落到临时文件，再用一个内容固定的 PowerShell 脚本复制过去。
 * 脚本里不拼任何用户输入，用户输入只会成为临时文件的数据。
 */

const HOSTS_FILE = 'C:\\Windows\\System32\\drivers\\etc\\hosts'
const BEGIN = '# >>> toolset managed >>>'
const END = '# <<< toolset managed <<<'

const execFileAsync = promisify(execFile)

const ENTRY = /^(\d{1,3}\.){3}\d{1,3}(\s+[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?)+$/

function userDataDir(): string {
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  return dir
}

function profilesFile(): string {
  return join(userDataDir(), 'hosts-profiles.json')
}

function backupFile(): string {
  return join(userDataDir(), 'hosts.backup')
}

function appliedFile(): string {
  return join(userDataDir(), 'hosts-applied.json')
}

function readProfiles(): HostsProfile[] {
  const file = profilesFile()
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((item) => {
        const value = item as Record<string, unknown>
        const id = typeof value.id === 'string' ? value.id : ''
        const name = typeof value.name === 'string' ? value.name : ''
        const entries = Array.isArray(value.entries)
          ? value.entries.filter((entry): entry is string => typeof entry === 'string')
          : []
        return id && name ? { id, name, entries } : null
      })
      .filter((item): item is HostsProfile => item !== null)
  } catch {
    return []
  }
}

function writeProfiles(profiles: HostsProfile[]): void {
  writeFileSync(profilesFile(), JSON.stringify(profiles, null, 2), 'utf8')
}

function readApplied(): string | null {
  const file = appliedFile()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { profileId?: unknown }
    return typeof parsed.profileId === 'string' ? parsed.profileId : null
  } catch {
    return null
  }
}

function writeApplied(profileId: string | null): void {
  writeFileSync(appliedFile(), JSON.stringify({ profileId }), 'utf8')
}

/** 把 hosts 拆成「托管块内容」与「块外原始内容」。缺失块时后者就是全文。 */
function split(raw: string): { managed: string[]; others: string[]; found: boolean } {
  const lines = raw.split(/\r?\n/)
  const begin = lines.findIndex((line) => line.trim() === BEGIN)
  const end = lines.findIndex((line) => line.trim() === END)
  if (begin === -1 || end === -1 || end < begin) {
    return { managed: [], others: lines, found: false }
  }
  return {
    managed: lines
      .slice(begin + 1, end)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#')),
    others: [...lines.slice(0, begin), ...lines.slice(end + 1)],
    found: true
  }
}

/** 用托管块替换，保留块外内容。原文件没有块时把块追加到末尾。 */
export function compose(raw: string, entries: string[]): string {
  const { others } = split(raw)
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const head = others.join(eol).replace(/[\r\n]+$/, '')
  const block = [BEGIN, ...entries, END].join(eol)
  const body = head ? `${head}${eol}${eol}${block}` : block
  return `${body}${eol}`
}

export function validateEntries(entries: unknown): string[] {
  if (!Array.isArray(entries)) throw new Error('条目必须是字符串数组')
  const result: string[] = []
  for (const item of entries) {
    if (typeof item !== 'string') throw new Error('条目必须是字符串')
    const line = item.trim()
    if (!line) continue
    if (!ENTRY.test(line)) {
      throw new Error(`这一行不合法：${line}。格式应为「IP 域名」，例如 127.0.0.1 api.test.com`)
    }
    result.push(line.replace(/\s+/g, ' '))
  }
  return result
}

async function readHostsFile(): Promise<{ raw: string; readable: boolean }> {
  try {
    const raw = await readFile(HOSTS_FILE, 'utf8')
    return { raw, readable: true }
  } catch {
    return { raw: '', readable: false }
  }
}

export async function snapshot(): Promise<HostsSnapshot> {
  const { raw, readable } = await readHostsFile()
  const { managed, others } = split(raw)
  return {
    file: HOSTS_FILE,
    readable,
    managed,
    others: others.filter((line) => line.trim() !== ''),
    appliedProfileId: readApplied(),
    profiles: readProfiles(),
    hasBackup: existsSync(backupFile())
  }
}

export async function saveProfile(input: unknown): Promise<HostsSnapshot> {
  const value = (input ?? {}) as Record<string, unknown>
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name) throw new Error('方案名不能为空')
  const entries = validateEntries(value.entries)
  const id = typeof value.id === 'string' && value.id ? value.id : randomUUID()

  const profiles = readProfiles()
  const index = profiles.findIndex((item) => item.id === id)
  const next: HostsProfile = { id, name, entries }
  if (index >= 0) profiles[index] = next
  else profiles.push(next)
  writeProfiles(profiles)
  return snapshot()
}

export async function deleteProfile(id: unknown): Promise<HostsSnapshot> {
  if (typeof id !== 'string' || !id) throw new Error('缺少方案 id')
  writeProfiles(readProfiles().filter((item) => item.id !== id))
  if (readApplied() === id) writeApplied(null)
  return snapshot()
}

/**
 * 提权写入。
 *
 * 三个安全要点：
 *   1. 脚本用 -EncodedCommand 内联，不写临时 .ps1。原先写到用户可写的 userData 再提权执行，
 *      同机低权限进程可以在 UAC 弹窗期间替换脚本，等于把管理员权限借给别人。
 *   2. 源路径直接嵌进脚本（单引号转义），不走命令行参数。
 *      实测确认 -EncodedCommand 后面不能再跟位置参数，PowerShell 会报
 *      「a command is already specified with -Command or -EncodedCommand」。
 *   3. 只有文件内容来自用户数据，它走临时文件，不参与脚本拼装。
 */
function elevateAndCopy(source: string): Promise<void> {
  // PowerShell 单引号字符串里的单引号要写成两个；这样路径含 ' 也不会失衡。
  const psQuote = (value: string): string => `'${value.replace(/'/g, "''")}'`

  const script = [
    "$ErrorActionPreference = 'Stop'",
    `Copy-Item -LiteralPath ${psQuote(source)} -Destination ${psQuote(HOSTS_FILE)} -Force`,
    'ipconfig /flushdns | Out-Null',
    'exit 0'
  ].join('\n')

  const encoded = Buffer.from(script, 'utf16le').toString('base64')

  const inner =
    `Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden ` +
    `-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',` +
    `'-EncodedCommand',${psQuote(encoded)}`

  return execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', inner],
    { windowsHide: true }
  ).then(() => undefined)
}

async function writeElevated(content: string): Promise<void> {
  const dir = userDataDir()
  const source = join(dir, 'hosts.next')
  await writeFile(source, content, 'utf8')

  // 首次写入前备份原文件，界面上可以一键恢复。
  if (!existsSync(backupFile()) && existsSync(HOSTS_FILE)) {
    try {
      copyFileSync(HOSTS_FILE, backupFile())
    } catch {
      // 备份失败不该挡住写入，恢复入口会显示为不可用。
    }
  }

  try {
    // -Verb RunAs 会弹 UAC；用户拒绝时 execFile 直接失败，这里转成可读的错误。
    await elevateAndCopy(source)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    if (/拒绝|denied|canceled|cancelled/i.test(text)) {
      throw new Error('取消或拒绝了管理员权限，hosts 未修改')
    }
    throw new Error(`写入 hosts 失败：${text}`)
  } finally {
    await unlink(source).catch(() => undefined)
  }
}

export async function apply(profileId: unknown): Promise<HostsApplyResult> {
  if (typeof profileId !== 'string' || !profileId) throw new Error('缺少方案 id')
  const profile = readProfiles().find((item) => item.id === profileId)
  if (!profile) throw new Error('方案不存在')

  const { raw, readable } = await readHostsFile()
  // 读不到就不能写：compose('') 只产出托管块，整体覆盖会抹掉用户原有内容。
  if (!readable) {
    throw new Error('读不到 hosts 文件，为了不覆盖你已有的配置，已中止')
  }

  const next = compose(raw, profile.entries)
  await writeElevated(next)

  // Start-Process -Wait 只等进程结束，不传递退出码。写入是否真的生效，
  // 只能靠重新读一遍确认 —— 否则提权里 Copy-Item 失败也会显示「已应用」。
  const after = await readHostsFile()
  const applied = split(after.raw).managed
  const expected = profile.entries.filter(Boolean)
  const same =
    applied.length === expected.length && applied.every((line, index) => line === expected[index])
  if (!after.readable || !same) {
    throw new Error('hosts 写入后校验不一致，可能被拒绝或被其他程序覆盖，请重新应用')
  }

  writeApplied(profile.id)
  return { applied: true, managed: applied }
}

export async function restore(): Promise<HostsApplyResult> {
  if (!existsSync(backupFile())) throw new Error('还没有备份，先应用一次方案才会生成备份')
  const backup = await readFile(backupFile(), 'utf8')
  await writeElevated(backup)
  writeApplied(null)
  const after = await readHostsFile()
  return { applied: true, managed: split(after.raw).managed }
}

export async function fileExists(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return Boolean(info?.isFile())
}
