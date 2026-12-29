import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CertItem, HealthReport } from '../shared/contract'
import * as certs from './certs'
import * as disk from './disk'
import * as index from './file-index'
import * as pathHealth from './path-health'
import * as nvm from './nvm'
import * as proxy from './proxy'
import * as sysview from './sysview'
import { countLevels, evaluateHealth, type HealthFacts } from './health'

/**
 * 环境体检的取数部分。
 *
 * 只调用各模块已有的只读能力，不写盘、不改配置。
 * 每项都有超时：某个 PowerShell 脚本卡住时，其余项照常出结果，
 * 卡住的那项在报告里标成「未知」而不是让整页一直转圈。
 */

const execFileAsync = promisify(execFile)

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}

async function collectGit(): Promise<{ version: string | null; error: string | null }> {
  try {
    const { stdout } = await execFileAsync('git', ['--version'], {
      timeout: 4000,
      windowsHide: true
    })
    const text = stdout.trim()
    return { version: text || null, error: text ? null : 'git --version 没有输出' }
  } catch (error) {
    return { version: null, error: messageOf(error) }
  }
}

async function collectCerts(): Promise<{ certs: CertItem[]; error: string | null }> {
  const stores = ['CurrentUser\\My', 'LocalMachine\\My']
  const results = await Promise.allSettled(
    stores.map((store) => withTimeout(certs.listCerts(store), 20_000, `读取证书存储 ${store} `))
  )
  const items: CertItem[] = []
  const errors: string[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') items.push(...result.value)
    else errors.push(messageOf(result.reason))
  }
  return {
    certs: certs.uniqueByThumbprint(items),
    error: errors.length > 0 ? errors.join('；') : null
  }
}

export async function check(): Promise<HealthReport> {
  const [
    nvmResult,
    gitResult,
    pathResult,
    proxyResult,
    certResult,
    servicesResult,
    startupResult,
    appsResult
  ] = await Promise.allSettled([
    withTimeout(nvm.readSnapshot(), 15_000, '读取 nvm '),
    collectGit(),
    withTimeout(pathHealth.collect(), 12_000, '读取 PATH '),
    withTimeout(proxy.state(), 15_000, '读取代理配置'),
    collectCerts(),
    withTimeout(sysview.services(), 25_000, '读取服务'),
    withTimeout(sysview.startup(), 25_000, '读取启动项'),
    withTimeout(sysview.apps(), 25_000, '读取已装软件')
  ])

  let volumes: HealthFacts['volumes'] = []
  try {
    volumes = disk.volumes()
  } catch {
    volumes = []
  }

  let indexStatus: HealthFacts['index'] = null
  try {
    indexStatus = index.status()
  } catch {
    indexStatus = null
  }

  const facts: HealthFacts = {
    nvm: nvmResult.status === 'fulfilled' ? nvmResult.value : null,
    nvmError: nvmResult.status === 'rejected' ? messageOf(nvmResult.reason) : null,
    gitVersion: gitResult.status === 'fulfilled' ? gitResult.value.version : null,
    gitError:
      gitResult.status === 'fulfilled' ? gitResult.value.error : messageOf(gitResult.reason),
    path:
      pathResult.status === 'fulfilled'
        ? pathResult.value
        : { entries: [], commands: [], error: messageOf(pathResult.reason) },
    proxy: proxyResult.status === 'fulfilled' ? proxyResult.value : null,
    proxyError: proxyResult.status === 'rejected' ? messageOf(proxyResult.reason) : null,
    certs: certResult.status === 'fulfilled' ? certResult.value.certs : [],
    certError:
      certResult.status === 'fulfilled' ? certResult.value.error : messageOf(certResult.reason),
    services:
      servicesResult.status === 'fulfilled'
        ? { items: servicesResult.value, error: null }
        : { items: [], error: messageOf(servicesResult.reason) },
    startup:
      startupResult.status === 'fulfilled'
        ? { items: startupResult.value, error: null }
        : { items: [], error: messageOf(startupResult.reason) },
    apps:
      appsResult.status === 'fulfilled'
        ? { items: appsResult.value, error: null }
        : { items: [], error: messageOf(appsResult.reason) },
    volumes,
    index: indexStatus
  }

  const items = evaluateHealth(facts)
  return { checkedAt: Date.now(), items, counts: countLevels(items) }
}
