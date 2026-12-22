import type {
  ProxyActual,
  ProxyChange,
  ProxyPlan,
  ProxyProfile,
  ProxyTarget,
  ProxyTargets
} from '../shared/contract'

/**
 * 代理改动 → 具体改动。纯函数，可单测。
 *
 * 和 disk.ts 的 planMigrate() 是同一个形状：先把「将要发生什么」算清楚给界面看，
 * 用户确认了再执行。不允许「点了应用才知道改了哪」。
 *
 * 四处各管各的，一次只算一项。这是刻意的：系统代理、git 代理、npm 代理、
 * npm 源是四个独立的位置，改一处不该连带改另外三处 —— 用户可能就想让
 * git 走 A、系统走 B，那是合法配置，不是「配错了」。
 *
 * 三处的取值格式并不一样，这是唯一需要动脑的地方：
 *   - 系统代理（注册表 ProxyServer）不带协议头，多个协议用分号分开：
 *       `127.0.0.1:7890`  或  `http=127.0.0.1:7890;https=127.0.0.1:7890`
 *   - git 的 http.proxy 要完整 URL：`http://127.0.0.1:7890`
 *   - npm 的 proxy 同样要完整 URL
 * 写错格式的后果是「显示已应用，但浏览器不走代理」，很难查。
 */

const ALLOWED = /^https?:\/\/[^\s"'`;]+$/i

/**
 * 合法 hosts 条目：IP 后面跟一个或多个域名。
 *
 * 和 hosts-format.ts 里的 ENTRY 是同一套规则，两处各留一份是刻意的：
 * 那边在落盘前校验，这边在预览时校验，都要能独立跑起来（这里不依赖 IO 层）。
 */
const HOSTS_ENTRY = /^(\d{1,3}\.){3}\d{1,3}(\s+[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?)+$/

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

/** 每一项写到哪，界面上「位置」那一列直接用这个。 */
export const WHERE_OF: Record<ProxyTarget, string> = {
  system: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  git: '~/.gitconfig',
  npm: '~/.npmrc',
  registry: '~/.npmrc',
  hosts: 'C:\\Windows\\System32\\drivers\\etc\\hosts'
}

/** 给人看的名字，报错与提示里统一用它。 */
export const LABEL_OF: Record<ProxyTarget, string> = {
  system: '系统代理',
  git: 'git 代理',
  npm: 'npm 代理',
  registry: 'npm 源',
  hosts: 'hosts'
}

/**
 * 按 target 校验并规整值。空串一律合法，表示清空。
 *
 * registry 的校验在这里独立一份，而不是调 registry.ts 的 validateRegistryUrl：
 * 这个文件是纯函数模块，不反向依赖 IO 层。
 */
function normalizeValue(target: ProxyTarget, value: string): string {
  if (target === 'registry') {
    const text = value.trim()
    if (!text) return ''
    let parsed: URL
    try {
      parsed = new URL(text)
    } catch {
      throw new Error('npm 源不是合法的 URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('npm 源只支持 http 或 https')
    }
    return text.replace(/\/+$/, '')
  }

  if (target === 'hosts') return normalizeHosts(value)

  return assertProxyUrl(value, LABEL_OF[target])
}

/**
 * hosts 托管块：按行拆、逐行校验、去重，再用 \n 拼回。
 *
 * 校验规则和 hosts-format.ts 的 validateEntries 保持一致（那边是落盘前的
 * 最后一道校验，这里是预览时的第一道）。刻意不 import 那个模块：
 * 它是 IO 层的邻居，而这个文件要能在 node --test 里裸跑。
 *
 * 空串合法：表示把托管块清空（标记行还在，块外内容不动）。
 */
function normalizeHosts(value: string): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of value.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (!HOSTS_ENTRY.test(line)) {
      throw new Error(`这一行不合法：${line}。格式应为「IP 域名」，例如 127.0.0.1 api.test.com`)
    }
    const normalized = line.replace(/\s+/g, ' ')
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out.join('\n')
}

/** 清空某项时要说清的后果。按 target 给一句，不写「某项」这种含糊话。 */
const CLEAR_WARNING: Record<ProxyTarget, string> = {
  system: '系统代理会被关掉，之后走直连',
  git: 'git 代理会被清空，之后走直连',
  npm: 'npm 代理会被清空，之后走直连',
  registry: 'npm 源会删掉，之后走 npm 默认源',
  hosts: 'hosts 托管块会被清空，块外你自己的内容不受影响'
}

/**
 * 按单项算改动。
 *
 * `value` 为空串是合法输入，表示清空那一处 —— 不再有「空 = 这一项不参与」
 * 这种二义性。用户双击某行、把内容删干净、回车，就该是「清空」，
 * 而不是「什么都没发生」。
 */
export function planTargetEdit(input: {
  target: ProxyTarget
  value: string
  noProxy?: string
  actual: ProxyActual
}): ProxyPlan {
  const changes: ProxyChange[] = []
  const blockers: string[] = []
  const warnings: string[] = []

  let to = ''
  try {
    to = normalizeValue(input.target, input.value)
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error))
  }

  const noProxy = String(input.noProxy ?? '').trim()
  if (noProxy && /[;"'`]/.test(noProxy)) {
    blockers.push('不走代理的地址里不要出现引号或分号')
  }

  if (blockers.length > 0) return { changes, blockers, warnings }

  changes.push({
    target: input.target,
    from: input.actual[input.target],
    to,
    where: WHERE_OF[input.target]
  })

  // 清空是正常操作，只提醒后果，不拦。
  if (!to) warnings.push(CLEAR_WARNING[input.target])
  if (input.target === 'npm' && noProxy) {
    warnings.push('npm 的 noproxy 只影响部分版本，本地地址建议同时用 NO_PROXY 环境变量')
  }
  /*
   * hosts 写盘要提权。这条提醒只在真的要写时给，让人对即将弹出的
   * 管理员确认框有预期 —— 不然会以为是应用出问题了。
   */
  if (input.target === 'hosts' && to !== input.actual.hosts) {
    warnings.push('hosts 在系统目录下，写入会弹出管理员权限确认框')
  }

  return { changes, blockers, warnings }
}

export interface PlanInput {
  profile: ProxyProfile
  actual: ProxyActual
}

/**
 * 旧「方案」→ 改动清单。
 *
 * 界面已经不用方案了，这里保留是为了兼容用户机器上存着的旧配置：
 * 按 targets 逐项算，再合并成一份计划。合并逻辑和新界面共用
 * planTargetEdit，避免两条路各写一套。
 */
export function planProxy({ profile, actual }: PlanInput): ProxyPlan {
  return planTargets({
    http: profile.http,
    https: profile.https,
    noProxy: profile.noProxy,
    registry: profile.registry,
    targets: profile.targets,
    actual
  })
}

/**
 * 按一份「含四项的值 + 勾选」算改动。旧方案入口用。
 *
 * 和 planTargetEdit 的区别只有「一次算几项」：这里按 targets 把勾上的
 * 几项各算一条，再拼起来。
 */
export function planTargets(input: {
  http: string
  https: string
  noProxy: string
  registry: string
  targets: ProxyTargets
  actual: ProxyActual
}): ProxyPlan {
  const changes: ProxyChange[] = []
  const blockers: string[] = []
  const warnings: string[] = []

  /*
   * 旧方案里 http 与 https 是两个独立字段，两个都要校验。
   *
   * 实际写入时只用其中一个（https 优先），但用户填错的可能是没被用到的那一个 ——
   * 现在放过它，等哪天改成用它才炸，反而更难查。
   */
  let http = ''
  let https = ''
  try {
    http = assertProxyUrl(input.http, 'HTTP 代理')
    https = assertProxyUrl(input.https, 'HTTPS 代理')
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error))
    return { changes, blockers, warnings }
  }

  // git 与 npm 只认一个代理：拉取仓库走 https 居多，取 https，没有就退回 http。
  const address = https || http
  const registry = input.registry.trim()

  const wanted: { target: ProxyTarget; value: string }[] = []
  if (input.targets.system) wanted.push({ target: 'system', value: address })
  if (input.targets.git) wanted.push({ target: 'git', value: address })
  if (input.targets.npm) wanted.push({ target: 'npm', value: address })
  // 旧语义：源为空表示这一项不参与，保持现状。单项编辑那边才把空当清空。
  if (input.targets.npm && registry) wanted.push({ target: 'registry', value: registry })

  if (wanted.length === 0) {
    blockers.push('没有勾选任何要写入的位置')
    return { changes, blockers, warnings }
  }

  for (const item of wanted) {
    const one = planTargetEdit({
      target: item.target,
      value: item.value,
      noProxy: input.noProxy,
      actual: input.actual
    })
    changes.push(...one.changes)
    /*
     * 同一个阻塞原因会在每一项里各出现一次（比如 noProxy 带分号）。
     * 原样拼起来会变成「不要出现引号或分号；不要出现引号或分号；…」，
     * 所以按文本去重。
     */
    for (const text of one.blockers) if (!blockers.includes(text)) blockers.push(text)
    /*
     * 清空的提醒在这里是噪音：方案应用一次改好几处，把「git 会被清空」
     * 「系统代理会被关掉」一起刷出来，反而盖住真正要看的 warning。
     * 单项编辑（新界面）那边仍然保留，因为那一次确实只清这一项。
     */
    for (const text of one.warnings) {
      if (text === CLEAR_WARNING[item.target]) continue
      if (!warnings.includes(text)) warnings.push(text)
    }
  }

  return { changes, blockers, warnings }
}

/** 有没有实际差异。界面用它决定要不要写盘。 */
export function hasChanges(plan: ProxyPlan): boolean {
  return plan.changes.some((item) => item.from.trim() !== item.to.trim())
}
