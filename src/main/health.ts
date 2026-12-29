import type {
  CertItem,
  DiskVolumeInfo,
  HealthItem,
  HealthLevel,
  IndexStatus,
  InstalledApp,
  NvmSnapshot,
  ProxyState,
  ServiceItem,
  StartupItem
} from '../shared/contract'
import type { PathFacts } from './path-health.ts'

/**
 * 环境体检的判定部分。
 *
 * 纯函数：只吃聚合好的事实（HealthFacts），吐出一份检查清单。
 * 取数放在 health-collect.ts，这里不碰磁盘也不起 PowerShell，
 * 这样「什么算警告、什么算问题」能直接单测。
 */

export interface HealthFacts {
  nvm: NvmSnapshot | null
  nvmError: string | null
  gitVersion: string | null
  gitError: string | null
  /** PATH 体检结果；读取失败时为带 error 的空结果或 null。 */
  path: PathFacts | null
  proxy: ProxyState | null
  proxyError: string | null
  /** 个人证书存储（当前用户 + 本机）合并去重后的证书。 */
  certs: CertItem[]
  certError: string | null
  services: { items: ServiceItem[]; error: string | null }
  startup: { items: StartupItem[]; error: string | null }
  apps: { items: InstalledApp[]; error: string | null }
  volumes: DiskVolumeInfo[]
  index: IndexStatus | null
}

const GB = 1024 ** 3

function item(
  id: string,
  title: string,
  level: HealthLevel,
  summary: string,
  detail = '',
  toolId: string | null = null,
  command: string | null = null,
  toolParams: Record<string, string> | null = null
): HealthItem {
  return { id, title, level, summary, detail, toolId, toolParams, command }
}

function cnOf(subject: string): string {
  const match = subject.match(/CN\s*=\s*([^,]+)/i)
  return match?.[1]?.trim() || subject || '（无名称）'
}

function certName(cert: CertItem): string {
  if (cert.friendlyName.trim()) return cert.friendlyName.trim()
  return cnOf(cert.subject)
}

function nodeItem(facts: HealthFacts): HealthItem {
  if (facts.nvmError) {
    return item('node', 'Node 版本', 'unknown', '无法读取 nvm 状态', facts.nvmError, 'node')
  }
  const snap = facts.nvm
  if (!snap || !snap.exePath) {
    return item(
      'node',
      'Node 版本',
      'warn',
      '未检测到 nvm',
      '没有找到 nvm.exe，无法列出或切换 Node 版本。',
      'node'
    )
  }
  const count = snap.installed.length
  const versions = snap.installed
    .map((entry) => (entry.current ? `${entry.version}（当前）` : entry.version))
    .join('、')
  if (snap.current) {
    return item(
      'node',
      'Node 版本',
      'ok',
      `当前 Node ${snap.current}`,
      `已安装 ${count} 个版本：${versions}`,
      'node'
    )
  }
  if (count > 0) {
    return item(
      'node',
      'Node 版本',
      'warn',
      '已安装 Node，但没有激活的当前版本',
      `已安装 ${count} 个版本：${versions}`,
      'node'
    )
  }
  return item(
    'node',
    'Node 版本',
    'warn',
    '还没有安装任何 Node 版本',
    '在 Node 版本页选一个版本安装，或手动输入版本号。',
    'node'
  )
}

function gitItem(facts: HealthFacts): HealthItem {
  if (facts.gitVersion) {
    return item('git', 'Git', 'ok', '已安装 Git', facts.gitVersion.trim())
  }
  return item(
    'git',
    'Git',
    'warn',
    '未检测到 Git',
    'PATH 里找不到 git 命令。项目页的分支、未推送提交与就绪检查都依赖它。',
    null,
    'winget install --id Git.Git -e --source winget'
  )
}

function pathItem(facts: HealthFacts): HealthItem {
  const info = facts.path
  if (!info || info.error) {
    return item('path', 'PATH 环境变量', 'unknown', '无法读取 PATH', info?.error ?? '', null)
  }
  const missing = info.entries.filter((entry) => !entry.exists)
  const duplicates = info.entries.filter((entry) => entry.duplicate)
  const shadowed = info.commands.filter((command) => command.matches.length > 1)
  const single = info.commands.filter((command) => command.matches.length === 1)
  const resolved = single.map((command) => `${command.name} → ${command.matches[0]}`)

  if (missing.length === 0 && duplicates.length === 0 && shadowed.length === 0) {
    return item(
      'path',
      'PATH 环境变量',
      'ok',
      `PATH 正常（${info.entries.length} 个目录）`,
      resolved.length > 0 ? `常见命令解析：\n${resolved.join('\n')}` : '',
      null
    )
  }

  const details: string[] = []
  if (missing.length > 0) {
    details.push(`失效目录（${missing.length}）：${missing.map((entry) => entry.path).join('、')}`)
  }
  if (duplicates.length > 0) {
    details.push(
      `重复目录（${duplicates.length}）：${duplicates.map((entry) => entry.path).join('、')}`
    )
  }
  for (const command of shadowed) {
    details.push(
      `${command.name} 被 ${command.matches.length} 个位置命中（实际用第一个）：${command.matches.join(' → ')}`
    )
  }
  if (resolved.length > 0) details.push(`其他命令：${resolved.join('；')}`)

  const summary: string[] = []
  if (missing.length > 0) summary.push(`${missing.length} 个失效目录`)
  if (duplicates.length > 0) summary.push(`${duplicates.length} 个重复目录`)
  if (shadowed.length > 0)
    summary.push(`${shadowed.map((item) => item.name).join('、')} 被多个位置命中`)

  return item(
    'path',
    'PATH 环境变量',
    'warn',
    `PATH 需留意：${summary.join('，')}`,
    details.join('\n'),
    null
  )
}

function proxyItem(facts: HealthFacts): HealthItem {
  if (facts.proxyError || !facts.proxy) {
    return item(
      'proxy',
      '代理与 npm 源',
      'unknown',
      '无法读取代理配置',
      facts.proxyError ?? '',
      'env'
    )
  }
  const { system, git, npm, registry } = facts.proxy.actual
  const detail = [
    `系统代理：${system || '未设置'}`,
    `git 代理：${git || '未设置'}`,
    `npm 代理：${npm || '未设置'}`,
    `npm 源：${registry || '官方源'}`
  ].join('\n')
  const configured = [system, git, npm].filter(Boolean).length
  if (configured === 0) {
    return item('proxy', '代理与 npm 源', 'ok', '直连，没有配置代理', detail, 'env')
  }
  if (configured === 3) {
    return item('proxy', '代理与 npm 源', 'ok', '系统、git、npm 三处代理都已配置', detail, 'env')
  }
  const missing = [!system && '系统代理', !git && 'git 代理', !npm && 'npm 代理']
    .filter(Boolean)
    .join('、')
  return item(
    'proxy',
    '代理与 npm 源',
    'warn',
    '代理只在部分位置生效',
    `${detail}\n${missing} 未设置，不同工具走的路可能不一致。`,
    'env'
  )
}

function certItem(facts: HealthFacts): HealthItem {
  if (facts.certError && facts.certs.length === 0) {
    return item('cert', '个人证书', 'unknown', '无法读取证书', facts.certError, 'cert')
  }
  const expired = facts.certs.filter((cert) => cert.daysLeft < 0)
  const soon = facts.certs.filter((cert) => cert.daysLeft >= 0 && cert.daysLeft <= 30)
  const describe = (cert: CertItem): string => {
    const state = cert.daysLeft < 0 ? '已过期' : `${cert.daysLeft} 天后到期`
    return `${certName(cert)}（${state}）`
  }
  if (expired.length > 0) {
    const extra = soon.length > 0 ? `，另有 ${soon.length} 张 30 天内到期` : ''
    const first = [...expired, ...soon][0]!
    return item(
      'cert',
      '个人证书',
      'error',
      `${expired.length} 张证书已过期${extra}`,
      [...expired, ...soon].map(describe).join('\n'),
      'cert',
      null,
      { store: first.store, attention: '1' }
    )
  }
  if (soon.length > 0) {
    return item(
      'cert',
      '个人证书',
      'warn',
      `${soon.length} 张证书 30 天内到期`,
      soon.map(describe).join('\n'),
      'cert',
      null,
      { store: soon[0]!.store, attention: '1' }
    )
  }
  const note = facts.certError ? `\n部分存储读取失败：${facts.certError}` : ''
  return item(
    'cert',
    '个人证书',
    'ok',
    `个人证书 ${facts.certs.length} 张，均未临近过期`,
    `只检查了「当前用户」和「本机」的个人存储，未检查受信任根证书。${note}`,
    'cert'
  )
}

function residueItem(facts: HealthFacts): HealthItem {
  const errors = [facts.services.error, facts.startup.error, facts.apps.error].filter(
    (value): value is string => Boolean(value)
  )
  const startup = facts.startup.items.filter((entry) => entry.missing)
  const apps = facts.apps.items.filter((entry) => entry.missing)
  const services = facts.services.items.filter((entry) => entry.missing)
  const total = startup.length + apps.length + services.length
  if (total === 0) {
    if (errors.length > 0) {
      return item(
        'residue',
        '卸载残留',
        'unknown',
        '部分系统项读取失败，未发现残留',
        errors.join('\n'),
        'local'
      )
    }
    return item(
      'residue',
      '卸载残留',
      'ok',
      '没有发现启动项、软件或服务残留',
      `检查了 ${facts.startup.items.length} 个启动项、${facts.apps.items.length} 个已装软件、${facts.services.items.length} 个服务。`,
      'local'
    )
  }
  const parts: string[] = []
  if (startup.length > 0) parts.push(`启动项：${startup.map((entry) => entry.name).join('、')}`)
  if (apps.length > 0) parts.push(`已装软件：${apps.map((entry) => entry.name).join('、')}`)
  if (services.length > 0) parts.push(`服务：${services.map((entry) => entry.name).join('、')}`)
  // 残留分属不同子视图，跳到最靠前的那一个：启动项 → 已装软件 → 服务。
  const view = startup.length > 0 ? 'startup' : apps.length > 0 ? 'apps' : 'services'
  return item(
    'residue',
    '卸载残留',
    'warn',
    `发现 ${total} 处卸载残留`,
    parts.join('\n'),
    'local',
    null,
    {
      tab: 'system',
      view
    }
  )
}

function diskItem(facts: HealthFacts): HealthItem {
  if (facts.volumes.length === 0) {
    return item('disk', '磁盘空间', 'unknown', '没有读取到磁盘卷', '', 'disk')
  }
  const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`
  const rows = facts.volumes.map((volume) => {
    const ratio = volume.totalBytes > 0 ? volume.freeBytes / volume.totalBytes : 1
    return { volume, ratio }
  })
  const detail = rows
    .map(
      ({ volume, ratio }) =>
        `${volume.letter} 剩余 ${gb(volume.freeBytes)} / ${gb(volume.totalBytes)}（${Math.round(ratio * 100)}%）`
    )
    .join('\n')
  const low = rows.filter(({ volume, ratio }) => ratio < 0.1 || volume.freeBytes < 5 * GB)
  if (low.length > 0) {
    const worst = [...low].sort((a, b) => a.ratio - b.ratio)[0]!
    const percent = Math.round(worst.ratio * 100)
    return item(
      'disk',
      '磁盘空间',
      'warn',
      `${worst.volume.letter} 剩余空间不足（${percent}%）`,
      detail,
      'disk'
    )
  }
  return item('disk', '磁盘空间', 'ok', '磁盘空间充足', detail, 'disk')
}

function indexItem(facts: HealthFacts): HealthItem {
  if (!facts.index || !facts.index.builtAt) {
    if (facts.index?.scanning) {
      return item(
        'index',
        '文件索引',
        'unknown',
        '文件索引正在建立',
        `已扫到 ${facts.index.scannedCount} 条。`,
        'filesearch'
      )
    }
    return item(
      'index',
      '文件索引',
      'warn',
      '文件索引还没建立',
      '建立后文件搜索才能秒出结果。',
      'filesearch'
    )
  }
  if (facts.index.error) {
    return item(
      'index',
      '文件索引',
      'warn',
      '文件索引上次建立出错',
      facts.index.error,
      'filesearch'
    )
  }
  return item('index', '文件索引', 'ok', `已索引 ${facts.index.entries} 个文件`, '', 'filesearch')
}

const SEVERITY: Record<HealthLevel, number> = { error: 0, warn: 1, unknown: 2, ok: 3 }

/** 评估所有检查项，并按严重程度排序：问题 → 警告 → 未知 → 通过。 */
export function evaluateHealth(facts: HealthFacts): HealthItem[] {
  const items = [
    nodeItem(facts),
    gitItem(facts),
    pathItem(facts),
    proxyItem(facts),
    certItem(facts),
    residueItem(facts),
    diskItem(facts),
    indexItem(facts)
  ]
  return items
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => SEVERITY[a.entry.level] - SEVERITY[b.entry.level] || a.index - b.index)
    .map(({ entry }) => entry)
}

export function countLevels(items: HealthItem[]): Record<HealthLevel, number> {
  const counts: Record<HealthLevel, number> = { ok: 0, warn: 0, error: 0, unknown: 0 }
  for (const entry of items) counts[entry.level] += 1
  return counts
}
