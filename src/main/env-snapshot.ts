import * as os from 'node:os'
import * as health from './health-collect'
import { readGlobalPackages, readSnapshot, versionDirOf } from './nvm'
import * as proxy from './proxy'
import * as pathHealth from './path-health'
import { formatSnapshot, type SnapshotData, type SnapshotPackage } from './env-snapshot-format'

/**
 * 开发环境快照的取数部分。
 *
 * 只读汇总：系统、运行时、全局 npm 包、代理 / npm 源、PATH 体检与体检摘要。
 * 各数据源互相独立，缺哪项就写「未读取」，不因为一项失败整份失败。
 */

function osLabel(): string {
  const type = os.type()
  const name = type === 'Windows_NT' ? 'Windows' : type
  return `${name} ${os.release()} (${os.arch()})`
}

/** 采集当前环境的结构化快照（不格式化），供导出 Markdown 与快照对比共用。 */
export async function collectData(): Promise<SnapshotData> {
  const [report, nvm, proxyState, path] = await Promise.all([
    health.check().catch(() => null),
    readSnapshot().catch(() => null),
    proxy.state().catch(() => null),
    pathHealth.collect().catch(() => null)
  ])

  let globalPackages: SnapshotPackage[] = []
  if (nvm?.current) {
    try {
      const packages = await readGlobalPackages(versionDirOf(nvm.current))
      globalPackages = packages.map((pkg) => ({ name: pkg.name, version: pkg.version }))
    } catch {
      globalPackages = []
    }
  }

  const gitItem = report?.items.find((item) => item.id === 'git')
  return {
    generatedAt: Date.now(),
    os: osLabel(),
    nodeCurrent: nvm?.current ?? null,
    nodeInstalled: nvm?.installed.map((item) => item.version) ?? [],
    nodeMirror: nvm?.mirror || null,
    gitVersion: gitItem?.level === 'ok' ? gitItem.detail || null : null,
    proxy: proxyState
      ? {
          system: proxyState.actual.system,
          git: proxyState.actual.git,
          npm: proxyState.actual.npm,
          registry: proxyState.actual.registry
        }
      : null,
    path,
    globalPackages,
    report
  }
}

/** 采集并生成快照 Markdown。 */
export async function collect(): Promise<string> {
  return formatSnapshot(await collectData())
}
