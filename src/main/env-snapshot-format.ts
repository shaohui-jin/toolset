import type { HealthLevel, HealthReport } from '../shared/contract'
import type { PathFacts } from './path-health.ts'

/**
 * 开发环境快照的纯格式化部分。
 *
 * 只做「事实 → Markdown」，不读磁盘也不起进程，方便直接单测；
 * 取数在 env-snapshot.ts。
 */

export interface SnapshotPackage {
  name: string
  version: string
}

export interface SnapshotProxy {
  system: string
  git: string
  npm: string
  registry: string
}

export interface SnapshotData {
  generatedAt: number
  os: string
  nodeCurrent: string | null
  nodeInstalled: string[]
  nodeMirror: string | null
  gitVersion: string | null
  proxy: SnapshotProxy | null
  path: PathFacts | null
  globalPackages: SnapshotPackage[]
  report: HealthReport | null
}

const LEVEL_TEXT: Record<HealthLevel, string> = {
  ok: '通过',
  warn: '警告',
  error: '问题',
  unknown: '未知'
}

/** 代理地址里可能带 user:pass@，写进快照前统一打码。 */
export function redactProxyUrl(value: string): string {
  if (!value) return ''
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@')
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function formatDate(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function proxyLine(label: string, value: string): string {
  return `- ${label}：${value ? redactProxyUrl(value) : '未设置'}`
}

function pathSection(info: PathFacts | null): string[] {
  const lines: string[] = ['## PATH']
  if (!info || info.error) {
    lines.push(`- 未能读取 PATH${info?.error ? `：${info.error}` : ''}`)
    lines.push('')
    return lines
  }
  const missing = info.entries.filter((entry) => !entry.exists)
  const duplicates = info.entries.filter((entry) => entry.duplicate)
  lines.push(
    `- 目录数：${info.entries.length}（失效 ${missing.length}，重复 ${duplicates.length}）`
  )
  if (missing.length > 0) {
    lines.push(`- 失效目录：${missing.map((entry) => entry.path).join('；')}`)
  }
  if (duplicates.length > 0) {
    lines.push(`- 重复目录：${duplicates.map((entry) => entry.path).join('；')}`)
  }
  if (info.commands.length > 0) {
    lines.push('- 常见命令解析：')
    for (const command of info.commands) {
      const [first, ...rest] = command.matches
      const suffix =
        rest.length > 0
          ? `（共 ${command.matches.length} 处，生效第一个；另有：${rest.join('；')}）`
          : ''
      lines.push(`  - ${command.name} → ${first}${suffix}`)
    }
  }
  lines.push('')
  return lines
}

/** 纯函数：把采集好的事实排成 Markdown，便于单测。 */
export function formatSnapshot(data: SnapshotData): string {
  const lines: string[] = []
  lines.push('# 开发环境快照', '')
  lines.push(`生成时间：${formatDate(data.generatedAt)}`, '')

  lines.push('## 系统')
  lines.push(`- ${data.os}`, '')

  lines.push('## 运行时')
  lines.push(`- Node 当前版本：${data.nodeCurrent ?? '未安装 / 未检测到 nvm'}`)
  lines.push(
    `- 已安装的 Node：${data.nodeInstalled.length > 0 ? data.nodeInstalled.join('、') : '无'}`
  )
  lines.push(`- Node 镜像：${data.nodeMirror || '默认'}`)
  lines.push(`- Git：${data.gitVersion ?? '未检测到'}`)
  if (data.globalPackages.length > 0) {
    lines.push('- 全局 npm 包（当前 Node）：')
    for (const pkg of data.globalPackages) lines.push(`  - ${pkg.name}@${pkg.version}`)
  } else {
    lines.push('- 全局 npm 包（当前 Node）：无 / 未读取')
  }
  lines.push('')

  lines.push('## 代理与 npm 源')
  if (data.proxy) {
    lines.push(proxyLine('系统代理', data.proxy.system))
    lines.push(proxyLine('git 代理', data.proxy.git))
    lines.push(proxyLine('npm 代理', data.proxy.npm))
    lines.push(`- npm 源：${data.proxy.registry || '官方源'}`)
  } else {
    lines.push('- 未能读取代理配置')
  }
  lines.push('')

  lines.push(...pathSection(data.path))

  lines.push('## 体检摘要')
  if (data.report) {
    const { counts } = data.report
    lines.push(
      `- 通过 ${counts.ok} · 警告 ${counts.warn} · 问题 ${counts.error} · 未知 ${counts.unknown}`
    )
    const issues = data.report.items.filter((item) => item.level !== 'ok')
    if (issues.length === 0) {
      lines.push('- 没有警告或问题')
    } else {
      for (const item of issues) {
        lines.push(`- [${LEVEL_TEXT[item.level]}] ${item.title}：${item.summary}`)
      }
    }
  } else {
    lines.push('- 未执行体检')
  }

  return `${lines.join('\n').trimEnd()}\n`
}
