import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CertItem, CertStore } from '../shared/contract'

const execFileAsync = promisify(execFile)

/**
 * 本机证书只读查看。
 *
 * 按存储加载，不一次把几百张证书全拉回来。
 * 存储名走白名单，不把页面传来的字符串拼进路径。
 */

export const CERT_STORES: CertStore[] = [
  { id: 'CurrentUser\\My', name: '个人', scope: '当前用户' },
  { id: 'CurrentUser\\Root', name: '受信任的根', scope: '当前用户' },
  { id: 'CurrentUser\\CA', name: '中间证书', scope: '当前用户' },
  { id: 'LocalMachine\\My', name: '个人', scope: '本机' },
  { id: 'LocalMachine\\Root', name: '受信任的根', scope: '本机' },
  { id: 'LocalMachine\\CA', name: '中间证书', scope: '本机' }
]

const STORE_IDS = new Set(CERT_STORES.map((item) => item.id))

export function assertCertStore(id: unknown): string {
  if (typeof id !== 'string' || !STORE_IDS.has(id)) {
    throw new Error('证书存储无效')
  }
  return id
}

const LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$store = $env:TOOLSET_CERT_STORE
$allowed = @(
  'CurrentUser\\My','CurrentUser\\Root','CurrentUser\\CA',
  'LocalMachine\\My','LocalMachine\\Root','LocalMachine\\CA'
)
if ($allowed -notcontains $store) { throw '证书存储无效' }
$rows = @(Get-ChildItem -Path ("Cert:\\" + $store) -ErrorAction SilentlyContinue | ForEach-Object {
  [pscustomobject]@{
    thumbprint = [string]$_.Thumbprint
    subject = [string]$_.Subject
    issuer = [string]$_.Issuer
    friendlyName = [string]$_.FriendlyName
    notBefore = $_.NotBefore.ToString('o')
    notAfter = $_.NotAfter.ToString('o')
    hasPrivateKey = [bool]$_.HasPrivateKey
  }
})
$rows | ConvertTo-Json -Compress -Depth 3
`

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

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function decorateCert(
  row: Omit<CertItem, 'daysLeft' | 'status'>,
  now = Date.now()
): CertItem {
  const end = Date.parse(row.notAfter)
  const daysLeft = Number.isFinite(end) ? Math.ceil((end - now) / 86400000) : 0
  const status: CertItem['status'] = daysLeft < 0 ? 'expired' : daysLeft <= 30 ? 'soon' : 'ok'
  return { ...row, daysLeft, status }
}

/**
 * 同一个逻辑存储会把多个物理存储叠在一起，同一张证书会被列两次。
 * 指纹相同就是同一张，保留第一次出现的那条。
 */
export function uniqueByThumbprint(items: CertItem[]): CertItem[] {
  const seen = new Set<string>()
  const result: CertItem[] = []
  for (const item of items) {
    const key = item.thumbprint.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

export function listStores(): CertStore[] {
  return CERT_STORES
}

export async function listCerts(storeId: unknown): Promise<CertItem[]> {
  const store = assertCertStore(storeId)
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', LIST_SCRIPT],
      {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, TOOLSET_CERT_STORE: store }
      }
    )
    const rows = parseJson(stdout)
      .map((item) => {
        const row = (item ?? {}) as Record<string, unknown>
        return decorateCert({
          store,
          thumbprint: text(row.thumbprint),
          subject: text(row.subject),
          issuer: text(row.issuer),
          friendlyName: text(row.friendlyName),
          notBefore: text(row.notBefore),
          notAfter: text(row.notAfter),
          hasPrivateKey: row.hasPrivateKey === true
        })
      })
      .filter((item) => item.thumbprint)
    return uniqueByThumbprint(rows).sort((a, b) => a.daysLeft - b.daysLeft)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`读取证书失败：${message.split(/\r?\n/)[0] ?? message}`)
  }
}
