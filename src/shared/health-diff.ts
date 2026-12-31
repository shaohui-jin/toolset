import type { HealthDiffDirection, HealthDiffEntry, HealthLevel } from './contract'

/**
 * 环境体检快照的数据结构与前后对比（纯函数）。
 *
 * 快照只记录「事实」：系统、运行时、代理 / npm 源、PATH、全局包与体检项；
 * 对比回答「昨天还好，今天坏了什么」—— 把两次快照的差异按「变差 / 变好 / 其他变化」
 * 排出来。不读盘也不起进程，方便直接单测。
 */

export interface SnapshotProxyFacts {
  system: string
  git: string
  npm: string
  registry: string
}

export interface SnapshotPathEntryFacts {
  path: string
  exists: boolean
  duplicate: boolean
}

export interface SnapshotPathCommandFacts {
  name: string
  matches: string[]
}

export interface SnapshotPathFacts {
  entries: SnapshotPathEntryFacts[]
  commands: SnapshotPathCommandFacts[]
  error: string | null
}

export interface SnapshotPackageFacts {
  name: string
  version: string
}

export interface SnapshotHealthItemFacts {
  id: string
  title: string
  level: HealthLevel
  summary: string
  /** 下面几项只用于完整存档，对比时不参与；旧快照可以没有。 */
  detail?: string
  toolId?: string | null
  toolParams?: Record<string, string> | null
  command?: string | null
}

export interface SnapshotReportFacts {
  checkedAt?: number
  counts: { ok: number; warn: number; error: number; unknown: number }
  items: SnapshotHealthItemFacts[]
}

export interface HealthSnapshotData {
  generatedAt: number
  os: string
  nodeCurrent: string | null
  nodeInstalled: string[]
  nodeMirror: string | null
  gitVersion: string | null
  proxy: SnapshotProxyFacts | null
  path: SnapshotPathFacts | null
  globalPackages: SnapshotPackageFacts[]
  report: SnapshotReportFacts | null
}

export interface HealthSnapshotDiffResult {
  entries: HealthDiffEntry[]
  summary: { better: number; worse: number; neutral: number }
}

/** 代理地址里可能带 user:pass@，写进快照或对比结果前统一打码。 */
export function redactProxyUrl(value: string): string {
  if (!value) return ''
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@')
}

/** 复制一份快照并把代理地址打码，落盘与对比展示都用它。 */
export function redactSnapshotProxy(data: HealthSnapshotData): HealthSnapshotData {
  if (!data.proxy) return data
  return {
    ...data,
    proxy: {
      system: redactProxyUrl(data.proxy.system),
      git: redactProxyUrl(data.proxy.git),
      npm: redactProxyUrl(data.proxy.npm),
      registry: redactProxyUrl(data.proxy.registry)
    }
  }
}

const LEVEL_TEXT: Record<HealthLevel, string> = {
  ok: '通过',
  warn: '警告',
  error: '问题',
  unknown: '未知'
}

const LEVEL_RANK: Record<HealthLevel, number> = {
  ok: 0,
  unknown: 1,
  warn: 2,
  error: 3
}

function levelDirection(from: HealthLevel, to: HealthLevel): HealthDiffDirection {
  const a = LEVEL_RANK[from] ?? 0
  const b = LEVEL_RANK[to] ?? 0
  if (b > a) return 'worse'
  if (b < a) return 'better'
  return 'neutral'
}

function isProblem(level: HealthLevel): boolean {
  return level === 'warn' || level === 'error'
}

/** 对比两份快照：变差的排最前，其次变好，最后其他变化。 */
export function diffSnapshots(
  before: HealthSnapshotData,
  after: HealthSnapshotData
): HealthSnapshotDiffResult {
  const entries: HealthDiffEntry[] = []

  const changed = (
    section: string,
    label: string,
    from: string,
    to: string,
    direction: HealthDiffDirection = 'neutral'
  ): void => {
    if (from === to) return
    entries.push({
      kind: 'changed',
      section,
      label,
      before: from || '（空）',
      after: to || '（空）',
      direction
    })
  }

  const listDiff = (section: string, label: string, from: string[], to: string[]): void => {
    const fromSet = new Set(from)
    const toSet = new Set(to)
    for (const item of to) {
      if (fromSet.has(item)) continue
      entries.push({
        kind: 'added',
        section,
        label: `${label} ${item}`,
        before: '—',
        after: item,
        direction: 'neutral'
      })
    }
    for (const item of from) {
      if (toSet.has(item)) continue
      entries.push({
        kind: 'removed',
        section,
        label: `${label} ${item}`,
        before: item,
        after: '—',
        direction: 'neutral'
      })
    }
  }

  /* 系统 */
  changed('系统', '操作系统', before.os, after.os)

  /* 运行时 */
  changed(
    '运行时',
    'Node 当前版本',
    before.nodeCurrent ?? '未检测到',
    after.nodeCurrent ?? '未检测到'
  )
  changed('运行时', 'Node 镜像', before.nodeMirror ?? '默认', after.nodeMirror ?? '默认')
  changed('运行时', 'Git 版本', before.gitVersion ?? '未检测到', after.gitVersion ?? '未检测到')
  listDiff('运行时', 'Node 版本', before.nodeInstalled, after.nodeInstalled)

  /* 代理与 npm 源 */
  const bp = before.proxy
  const ap = after.proxy
  if (!bp || !ap) {
    if (bp || ap) {
      entries.push({
        kind: 'changed',
        section: '代理与 npm 源',
        label: '代理配置',
        before: bp ? '已读取' : '未读取',
        after: ap ? '已读取' : '未读取',
        direction: 'neutral'
      })
    }
  } else {
    changed(
      '代理与 npm 源',
      '系统代理',
      redactProxyUrl(bp.system) || '未设置',
      redactProxyUrl(ap.system) || '未设置'
    )
    changed(
      '代理与 npm 源',
      'git 代理',
      redactProxyUrl(bp.git) || '未设置',
      redactProxyUrl(ap.git) || '未设置'
    )
    changed(
      '代理与 npm 源',
      'npm 代理',
      redactProxyUrl(bp.npm) || '未设置',
      redactProxyUrl(ap.npm) || '未设置'
    )
    changed(
      '代理与 npm 源',
      'npm 源',
      redactProxyUrl(bp.registry) || '官方源',
      redactProxyUrl(ap.registry) || '官方源'
    )
  }

  /* PATH */
  const bpath = before.path
  const apath = after.path
  if (!bpath || !apath) {
    if (bpath || apath) {
      entries.push({
        kind: 'changed',
        section: 'PATH',
        label: 'PATH 读取',
        before: bpath ? '已读取' : '未读取',
        after: apath ? '已读取' : '未读取',
        direction: 'neutral'
      })
    }
  } else if (!bpath.error && !apath.error) {
    const bEntries = new Map(bpath.entries.map((entry) => [entry.path.toLowerCase(), entry]))
    const aEntries = new Map(apath.entries.map((entry) => [entry.path.toLowerCase(), entry]))
    if (bpath.entries.length !== apath.entries.length) {
      changed('PATH', '目录数', String(bpath.entries.length), String(apath.entries.length))
    }

    for (const [key, entry] of aEntries) {
      const prev = bEntries.get(key)
      const wasMissing = prev ? !prev.exists : false
      const wasDuplicate = prev ? prev.duplicate : false
      if (!entry.exists && !wasMissing) {
        entries.push({
          kind: 'added',
          section: 'PATH',
          label: `失效目录 ${entry.path}`,
          before: prev ? '有效' : '—',
          after: '失效',
          direction: 'worse'
        })
      } else if (entry.exists && wasMissing) {
        entries.push({
          kind: 'changed',
          section: 'PATH',
          label: `失效目录 ${entry.path}`,
          before: '失效',
          after: '已恢复',
          direction: 'better'
        })
      }
      if (entry.duplicate && !wasDuplicate) {
        entries.push({
          kind: 'added',
          section: 'PATH',
          label: `重复目录 ${entry.path}`,
          before: prev ? '首次出现' : '—',
          after: '重复',
          direction: 'worse'
        })
      } else if (!entry.duplicate && wasDuplicate) {
        entries.push({
          kind: 'changed',
          section: 'PATH',
          label: `重复目录 ${entry.path}`,
          before: '重复',
          after: '已去重',
          direction: 'better'
        })
      }
    }
    for (const [key, entry] of bEntries) {
      if (aEntries.has(key)) continue
      // 目录被移出 PATH：之前失效的算变好，之前正常的只是变化
      const missing = !entry.exists
      entries.push({
        kind: 'removed',
        section: 'PATH',
        label: `PATH 目录 ${entry.path}`,
        before: missing ? '失效' : '有效',
        after: '—',
        direction: missing ? 'better' : 'neutral'
      })
    }

    const bCommands = new Map(
      bpath.commands.map((command) => [command.name, command.matches[0] ?? ''])
    )
    const aCommands = new Map(
      apath.commands.map((command) => [command.name, command.matches[0] ?? ''])
    )
    for (const [name, afterMatch] of aCommands) {
      const beforeMatch = bCommands.get(name)
      if (beforeMatch === undefined) {
        entries.push({
          kind: 'added',
          section: 'PATH',
          label: `命令 ${name}`,
          before: '未找到',
          after: afterMatch || '未找到',
          direction: 'neutral'
        })
      } else if (beforeMatch !== afterMatch) {
        changed('PATH', `命令 ${name} 生效路径`, beforeMatch || '未找到', afterMatch || '未找到')
      }
    }
    for (const [name, beforeMatch] of bCommands) {
      if (aCommands.has(name)) continue
      entries.push({
        kind: 'removed',
        section: 'PATH',
        label: `命令 ${name}`,
        before: beforeMatch || '未找到',
        after: '未找到',
        direction: 'neutral'
      })
    }
  } else {
    changed(
      'PATH',
      'PATH 读取错误',
      bpath.error ?? '正常',
      apath.error ?? '正常',
      bpath.error && !apath.error ? 'better' : !bpath.error && apath.error ? 'worse' : 'neutral'
    )
  }

  /* 全局 npm 包 */
  const bPkgs = new Map(before.globalPackages.map((pkg) => [pkg.name, pkg.version]))
  const aPkgs = new Map(after.globalPackages.map((pkg) => [pkg.name, pkg.version]))
  for (const [name, version] of aPkgs) {
    const prev = bPkgs.get(name)
    if (prev === undefined) {
      entries.push({
        kind: 'added',
        section: '全局 npm 包',
        label: name,
        before: '—',
        after: version,
        direction: 'neutral'
      })
    } else if (prev !== version) {
      entries.push({
        kind: 'changed',
        section: '全局 npm 包',
        label: name,
        before: prev,
        after: version,
        direction: 'neutral'
      })
    }
  }
  for (const [name, version] of bPkgs) {
    if (aPkgs.has(name)) continue
    entries.push({
      kind: 'removed',
      section: '全局 npm 包',
      label: name,
      before: version,
      after: '—',
      direction: 'neutral'
    })
  }

  /* 体检项 */
  const br = before.report
  const ar = after.report
  if (br && ar) {
    const bItems = new Map(br.items.map((item) => [item.id, item]))
    const aItems = new Map(ar.items.map((item) => [item.id, item]))
    for (const [id, item] of aItems) {
      const prev = bItems.get(id)
      if (!prev) {
        entries.push({
          kind: 'added',
          section: '体检项',
          label: item.title,
          before: '—',
          after: `[${LEVEL_TEXT[item.level] ?? item.level}] ${item.summary}`,
          direction: isProblem(item.level) ? 'worse' : 'neutral'
        })
        continue
      }
      if (prev.level !== item.level) {
        entries.push({
          kind: 'changed',
          section: '体检项',
          label: `${item.title} 级别`,
          before: LEVEL_TEXT[prev.level] ?? prev.level,
          after: LEVEL_TEXT[item.level] ?? item.level,
          direction: levelDirection(prev.level, item.level)
        })
      }
      if (prev.summary !== item.summary) {
        entries.push({
          kind: 'changed',
          section: '体检项',
          label: `${item.title} 摘要`,
          before: prev.summary,
          after: item.summary,
          direction: prev.level === item.level ? 'neutral' : levelDirection(prev.level, item.level)
        })
      }
    }
    for (const [id, prev] of bItems) {
      if (aItems.has(id)) continue
      entries.push({
        kind: 'removed',
        section: '体检项',
        label: prev.title,
        before: `[${LEVEL_TEXT[prev.level] ?? prev.level}] ${prev.summary}`,
        after: '—',
        direction: isProblem(prev.level) ? 'better' : 'neutral'
      })
    }
  } else if (br || ar) {
    entries.push({
      kind: 'changed',
      section: '体检项',
      label: '体检',
      before: br
        ? `通过 ${br.counts.ok} · 警告 ${br.counts.warn} · 问题 ${br.counts.error}`
        : '未执行',
      after: ar
        ? `通过 ${ar.counts.ok} · 警告 ${ar.counts.warn} · 问题 ${ar.counts.error}`
        : '未执行',
      direction: 'neutral'
    })
  }

  // 变差的排最前（稳定排序），让人先看到「今天坏了什么」
  const rank: Record<HealthDiffDirection, number> = { worse: 0, better: 1, neutral: 2 }
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank[a.entry.direction] - rank[b.entry.direction] || a.index - b.index)
    .map((item) => item.entry)

  const summary = { better: 0, worse: 0, neutral: 0 }
  for (const entry of sorted) summary[entry.direction] += 1
  return { entries: sorted, summary }
}
