import type { CertItem } from '../shared/contract'

/** 证书展示名：优先友好名，否则取 Subject 里的 CN。 */
export function certDisplayName(item: Pick<CertItem, 'friendlyName' | 'subject'>): string {
  if (item.friendlyName.trim()) return item.friendlyName.trim()
  const match = item.subject.match(/CN\s*=\s*([^,]+)/i)
  return match?.[1]?.trim() || item.subject || '（无名称）'
}

export function certMatches(item: CertItem, keyword: string): boolean {
  const q = keyword.trim().toLowerCase()
  if (!q) return true
  return [item.friendlyName, item.subject, item.issuer, item.thumbprint]
    .join('\n')
    .toLowerCase()
    .includes(q)
}
