import type {
  ProxyActual,
  ProxyChange,
  ProxyPlan,
  ProxyProfile,
  ProxyTargets
} from '../shared/contract'

/**
 * 代理方案 → 具体改动。纯函数，可单测。
 *
 * 和 disk.ts 的 planMigrate() 是同一个形状：先把「将要发生什么」算清楚给界面看，
 * 用户确认了再执行。不允许「点了应用才知道改了哪」。
 *
 * 三处的取值格式并不一样，这是唯一需要动脑的地方：
 *   - 系统代理（注册表 ProxyServer）不带协议头，多个协议用分号分开：
 *       `127.0.0.1:7890`  或  `http=127.0.0.1:7890;https=127.0.0.1:7890`
 *   - git 的 http.proxy 要完整 URL：`http://127.0.0.1:7890`
 *   - npm 的 proxy 同样要完整 URL
 * 写错格式的后果是「显示已应用，但浏览器不走代理」，很难查。
 */

const ALLOWED = /^https?:\/\/[^\s"'`;]+$/i

/** 校验用户填的代理地址。空串合法，表示直连。 */
export function assertProxyUrl(value: string, label: string): string {
  const text = value.trim()
  if (!text) return ''
  if (!ALLOWED.test(text)) {
    throw new Error(`${label} 只接受 http:// 或 https:// 开头的地址，不要带引号和分号`)
  }
  // 统一去掉末尾斜杠：`http://127.0.0.1:7890/` 与不带斜杠是同一个东西，
  // 留着会让「当前值」和「目标值」比不相等，每次都显示有改动。
  return text.replace(/\/+$/, '')
}

/** 把完整 URL 转成注册表用的 `host:port`。 */
function bareHost(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
}

/**
 * 系统代理的 ProxyServer 值。
 *
 * http 与 https 指向同一个地址时写单个 `host:port`（Windows 会把所有协议都用它）；
 * 不同时按协议分别写。这是 Windows 自己的语法，不是我们的发明。
 */
export function systemProxyValue(http: string, https: string): string {
  const h = http ? bareHost(http) : ''
  const s = https ? bareHost(https) : ''
  if (!h && !s) return ''
  if (h && s) {
    if (h === s) return h
    return `http=${h};https=${s}`
  }
  return h || s
}

/**
 * 解析已有的 ProxyServer 值，还原成完整 URL。
 * 界面上要显示「当前值」，只给 `127.0.0.1:7890` 会让人分不清是 http 还是 https。
 */
export function parseSystemProxy(raw: string): string {
  const text = raw.trim()
  if (!text) return ''
  if (!text.includes('=')) return text.includes('://') ? text : `http://${text}`

  // `http=a:1;https=b:2` 取 https（有就用它），没有再取 http。
  const parts = new Map<string, string>()
  for (const piece of text.split(';')) {
    const [key, value] = piece.split('=')
    if (key && value) parts.set(key.trim().toLowerCase(), value.trim())
  }
  const chosen = parts.get('https') ?? parts.get('http')
  return chosen ? `http://${chosen}` : ''
}

export interface PlanInput {
  profile: ProxyProfile
  actual: ProxyActual
}

/**
 * 直接编辑的入参。
 *
 * 和 ProxyProfile 的区别只有「没有 id 和 name」——
 * 代理只有一份配置，不需要先给它起名字。
 */
export interface EditInput {
  http: string
  https: string
  noProxy: string
  registry: string
  targets: ProxyTargets
}

/**
 * 算出改动清单。
 *
 * blockers 非空时界面不允许执行 —— 和磁盘迁移一样，宁可什么都不做，
 * 也不能把用户的代理配置写成半截。
 */
export function planProxy({ profile, actual }: PlanInput): ProxyPlan {
  return planEdit({ ...profile, actual })
}

/**
 * 直接按值算改动。这是真正干活的那个，planProxy 只是把它包了一层。
 *
 * 界面现在直接调这个：代理只有一份配置，不需要先存成方案再预览。
 */
export function planEdit(input: EditInput & { actual: ProxyActual }): ProxyPlan {
  const changes: ProxyChange[] = []
  const blockers: string[] = []
  const warnings: string[] = []

  let http = ''
  let https = ''
  try {
    http = assertProxyUrl(input.http, 'HTTP 代理')
    https = assertProxyUrl(input.https, 'HTTPS 代理')
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error))
  }

  const noProxy = input.noProxy.trim()
  if (noProxy && /[;"'`]/.test(noProxy)) {
    blockers.push('不走代理的地址里不要出现引号或分号')
  }

  if (blockers.length > 0) return { changes, blockers, warnings }

  const targets = input.targets
  const actual = input.actual

  if (targets.system) {
    /*
     * 界面统一显示完整 URL，但注册表里存的是 `host:port`。
     * 这里 to 用完整 URL 是为了让「当前值 → 目标值」两栏可比 ——
     * 一边 `http://127.0.0.1:7890`、一边 `127.0.0.1:7890` 会让人以为没配好。
     * 真正写入时由 proxy.ts 调 systemProxyValue 转成注册表格式。
     */
    changes.push({
      target: 'system',
      from: actual.system,
      to: https || http,
      where: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    })
  }

  if (targets.git) {
    // git 只认一个代理，取 https 的（拉取仓库走 https 居多），没有就退回 http。
    const to = https || http
    changes.push({ target: 'git', from: actual.git, to, where: '~/.gitconfig' })
    if (!to) warnings.push('git 代理会被清空，之后走直连')
  }

  if (targets.npm) {
    const to = https || http
    changes.push({ target: 'npm', from: actual.npm, to, where: '~/.npmrc' })
    if (noProxy) {
      warnings.push('npm 的 noproxy 只影响部分版本，本地地址建议同时用 NO_PROXY 环境变量')
    }
  }

  /*
   * 第四项：npm 源。
   *
   * 和上面三项并列，因为它写的是同一个 ~/.npmrc。区别只在值的来源 ——
   * 前三项来自用户手输的 http/https，这一项来自固定的源列表。
   * 所以它挂在 targets.npm 下面：勾了「写 npm」才写源，不勾就整份 npmrc 都不动。
   */
  if (targets.npm && input.registry.trim()) {
    const to = input.registry.trim().replace(/\/+$/, '')
    changes.push({ target: 'registry', from: actual.registry, to, where: '~/.npmrc' })
  }

  if (changes.length === 0) {
    blockers.push('没有勾选任何要写入的位置')
  }

  // 系统代理开了但 git 没开，是很常见的「配了一半」：提醒但不拦。
  if (targets.system && !targets.git && actual.git) {
    warnings.push('系统代理会改，但 git 仍保留原来的代理，两边可能不一致')
  }

  return { changes, blockers, warnings }
}

/** 有没有实际差异。界面用它决定「应用」按钮是否可点。 */
export function hasChanges(plan: ProxyPlan): boolean {
  return plan.changes.some((item) => item.from.trim() !== item.to.trim())
}
