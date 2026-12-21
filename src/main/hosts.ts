import { app } from 'electron'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { HostsApplyResult, HostsProfile, HostsSnapshot } from '../shared/contract'
import { compose, split, validateEntries } from './hosts-format'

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

const execFileAsync = promisify(execFile)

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

async function readHostsFile(): Promise<{ raw: string; readable: boolean }> {
  try {
    const raw = await readFile(HOSTS_FILE, 'utf8')
    /*
     * BOM 在这里剥掉：split 自己也会剥，但读出来的原始内容还要给
     * compose 用，统一在入口处理一次，避免各处重复判断。
     * compose 会按原样把 BOM 补回去。
     */
    return { raw: raw.replace(/^\uFEFF/, ''), readable: true }
  } catch {
    return { raw: '', readable: false }
  }
}

export async function snapshot(): Promise<HostsSnapshot> {
  const { raw, readable } = await readHostsFile()
  const { managed, others, before } = split(raw)
  return {
    file: HOSTS_FILE,
    readable,
    managed,
    others: others.filter((line) => line.trim() !== ''),
    /*
     * 托管块前面有几行块外内容。界面据此把块插回原位，画出整份文件。
     * 没有块时给 -1，界面把块追加到末尾（和 compose 的落盘行为一致）。
     */
    managedAt: before,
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
 * 为什么不用「子进程里 Start-Process -Verb RunAs」：
 * Electron 的子进程没有交互式窗口站，UAC 弹窗无法呈现。实测表现为
 * 子进程直接挂住不返回，execFile 最终以 spawn EPERM 失败 ——
 * 不是权限不够，是这条路在当前上下文里根本不成立。
 *
 * 现在的做法：
 *   1. 把要执行的脚本写进临时 .ps1（路径随机，落在 userData）
 *   2. 用**可见**的 powershell 窗口去跑 Start-Process -Verb RunAs
 *      （-WindowStyle Hidden 会把 UAC 一起藏掉，必须去掉）
 *   3. 提权脚本把结果写进 result 文件，父进程轮询它拿成败
 *   4. 无论成败都清理临时文件
 *
 * 安全约束不变：
 *   - 脚本内容固定，不拼接任何用户输入；用户数据只作为被复制的源文件内容
 *   2. 路径用 PowerShell 单引号转义，含 ' 也不会失衡
 *   3. 临时脚本放在 userData，执行前即刻写入，执行后立即删除
 */
const ELEVATE_TIMEOUT_MS = 90_000

function psQuote(value: string): string {
  // PowerShell 单引号字符串里的单引号要写成两个。
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * 提权执行一段固定脚本。
 *
 * @param body 脚本主体。只能包含固定内容与经 psQuote 转义后的路径。
 * @param resultFile 脚本把结果写到这里，父进程轮询读取。
 */
async function elevate(body: string, resultFile: string): Promise<void> {
  const dir = userDataDir()
  const tag = randomUUID()
  const scriptFile = join(dir, `elev-${tag}.ps1`)

  /*
   * 脚本自己负责写结果：提权进程的退出码传不回来
   * （Start-Process -Wait 不传递子进程退出码），只能靠落文件。
   */
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    body,
    `  'ok' | Set-Content -LiteralPath ${psQuote(resultFile)} -Encoding UTF8`,
    '} catch {',
    `  ('err|' + $_.Exception.Message) | Set-Content -LiteralPath ${psQuote(resultFile)} -Encoding UTF8`,
    '  exit 1',
    '}'
  ].join('\r\n')

  await writeFile(scriptFile, script, 'utf8')
  await unlink(resultFile).catch(() => undefined)

  try {
    /*
     * 外层 powershell 必须可见：UAC 对话框挂在它下面，
     * -WindowStyle Hidden 会让确认框一起消失，用户看不到也就无法同意。
     */
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Start-Process -FilePath powershell.exe -Verb RunAs -Wait ` +
          `-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',${psQuote(scriptFile)}`
      ],
      { windowsHide: false, timeout: ELEVATE_TIMEOUT_MS }
    )
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    // 用户在 UAC 里点了「否」时，Start-Process 报的是「操作已被用户取消」。
    if (/取消|cancel/i.test(text)) {
      throw new Error('取消或拒绝了管理员权限，hosts 未修改')
    }
    if (/EPERM|EACCES/i.test(text)) {
      throw new Error(
        '无法弹出管理员确认框。如果这是从无界面的会话（远程、服务）启动的，请在本机桌面上操作，或用管理员身份启动本应用'
      )
    }
    throw new Error(`请求管理员权限失败：${text.split(/\r?\n/)[0] ?? text}`)
  } finally {
    // 结果文件在读之前不能删，这里只清脚本。
    await unlink(scriptFile).catch(() => undefined)
  }

  // 等结果文件落地：UAC 通过后脚本才开始跑，写入可能还要一两秒。
  const deadline = Date.now() + ELEVATE_TIMEOUT_MS
  let verdict: string | null = null
  while (Date.now() < deadline) {
    if (existsSync(resultFile)) {
      verdict = await readFile(resultFile, 'utf8').catch(() => null)
      if (verdict !== null) break
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  await unlink(resultFile).catch(() => undefined)

  if (verdict === null) {
    throw new Error('等待写入结果超时。可能确认框被关掉了，或写入被安全软件拦截')
  }
  const text = verdict.replace(/^\uFEFF/, '').trim()
  if (text.startsWith('err|')) {
    throw new Error(explainWriteError(text.slice(4)))
  }
}

/**
 * 把提权脚本抛出的原始错误翻成能照着做的说明。
 *
 * 最常见的「访问被拒绝」不是权限不够 —— 提权已经生效（脚本里能读到
 * admin=True），但企业安全软件会拦 hosts 的写入。用户看到原始报错
 * 会以为是应用有 bug，所以这里直接点名可能的原因和下一步。
 */
function explainWriteError(raw: string): string {
  const message = raw.trim() || '未知原因'
  if (/拒绝|denied|access/i.test(message)) {
    return [
      '写入 hosts 被拒绝。管理员权限已经拿到，所以多半是安全软件在保护这个文件。',
      '请检查 Kaspersky、腾讯电脑管家、360 这类安全软件的「系统文件保护」或「hosts 防篡改」，',
      '把 hosts 文件或本应用加入白名单后重试。',
      `原始错误：${message}`
    ].join('')
  }
  if (/read-only|只读/i.test(message)) {
    return `hosts 文件是只读的，先去掉只读属性再试。原始错误：${message}`
  }
  return `写入 hosts 失败：${message}`
}

function elevateAndCopy(source: string, resultFile: string): Promise<void> {
  return elevate(
    `  Copy-Item -LiteralPath ${psQuote(source)} -Destination ${psQuote(HOSTS_FILE)} -Force\r\n` +
      '  ipconfig /flushdns | Out-Null',
    resultFile
  )
}

async function writeElevated(content: string): Promise<void> {
  const dir = userDataDir()
  const source = join(dir, 'hosts.next')
  const resultFile = join(dir, 'hosts-result.txt')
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
    /*
     * 提权里已经做过错误归类（拒绝、EPERM、超时），这里不要再包一层，
     * 否则「取消或拒绝了管理员权限」会被改写成「写入 hosts 失败：…」。
     */
    await elevateAndCopy(source, resultFile)
  } finally {
    await unlink(source).catch(() => undefined)
    await unlink(resultFile).catch(() => undefined)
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
    throw new Error(
      [
        'hosts 写入后校验不一致：文件内容和要写的不一样。',
        '如果提权时已经点过「是」，多半是安全软件把写入回滚了（Kaspersky、腾讯电脑管家这类会保护 hosts）。',
        '把 hosts 或本应用加入白名单后重试。'
      ].join('')
    )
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
