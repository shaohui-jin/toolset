import { net, safeStorage, session } from 'electron'
import { randomUUID } from 'node:crypto'
import type {
  JenkinsBuildState,
  JenkinsBuildsResult,
  JenkinsBuildLog,
  JenkinsInstance,
  JenkinsInstanceInput,
  JenkinsJob,
  JenkinsJobHit,
  JenkinsLogChunk,
  JenkinsParam,
  JenkinsParamKind,
  JenkinsSearchResult
} from '../shared/contract'
import { BUILD_HISTORY_DEFAULT, clampBuildLimit, parseBuilds } from './jenkins-parse'

/**
 * Jenkins：列 job、填参数、触发构建、跟进进度、尾随日志。
 *
 * 三条硬约束，改代码时不要破：
 *
 *   1. Token 只出现在 request() 的 Authorization 头里。任何返回值、错误信息、
 *      日志都不能带它 —— 渲染进程一旦拿到，整个加密存储就白做了。
 *   2. 所有 URL 都必须是该实例地址的前缀。页面传什么就请求什么，等于把
 *      「带着 token 请求任意地址」的能力交给了渲染进程。这和 ports.ts 里
 *      assertPid 是同一套思路：主进程只认白名单里的东西。
 *   3. 用 Electron 的 net.request 而不是 Node 的 fetch。net 走系统代理、
 *      自带 Cookie 罐（按实例分 partition）、能装证书校验回调。公司内网的
 *      Jenkins 这三样全都要。
 */

/* ---------- 存储（由 index.ts 注入，模块本身不碰 userData） ---------- */

/** 落盘格式。tokenEnc 是 safeStorage 加密后的 base64。 */
export interface StoredInstance {
  id: string
  name: string
  url: string
  username: string
  tokenEnc: string
  allowInsecureTls: boolean
}

export interface JenkinsStore {
  read: () => Promise<StoredInstance[]>
  write: (items: StoredInstance[]) => Promise<void>
}

let store: JenkinsStore | null = null
/** 没注入 store 时的兜底，测试与早期调用不会崩。 */
let memory: StoredInstance[] = []

export function useJenkinsStore(next: JenkinsStore): void {
  store = next
}

async function readAll(): Promise<StoredInstance[]> {
  if (!store) return [...memory]
  try {
    const items = await store.read()
    // 落盘内容来自磁盘，逐字段收一遍，损坏的条目直接丢掉而不是让后面全崩。
    return items.filter(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        typeof item.url === 'string' &&
        typeof item.username === 'string'
    )
  } catch {
    // 文件损坏当作空，不影响新建实例。
    return []
  }
}

async function writeAll(items: StoredInstance[]): Promise<void> {
  memory = items
  if (store) await store.write(items)
}

function toPublic(item: StoredInstance): JenkinsInstance {
  return {
    id: item.id,
    name: item.name,
    url: item.url,
    username: item.username,
    hasToken: Boolean(item.tokenEnc),
    allowInsecureTls: Boolean(item.allowInsecureTls)
  }
}

export async function listInstances(): Promise<JenkinsInstance[]> {
  return (await readAll()).map(toPublic)
}

/**
 * 规范化实例地址：只留 origin + path，去掉尾斜杠与查询串。
 * 后面所有 URL 前缀校验都基于这个结果。
 */
function normalizeUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error('地址不是合法的 URL，例如 https://jenkins.example.com')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('地址只支持 http 或 https')
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${path}`
}

export async function saveInstance(input: JenkinsInstanceInput): Promise<JenkinsInstance[]> {
  const name = input.name.trim()
  if (!name) throw new Error('实例名不能为空')

  const url = normalizeUrl(input.url)
  const username = input.username.trim()
  if (!username) throw new Error('用户名不能为空')

  const items = await readAll()
  const existing = input.id ? items.find((item) => item.id === input.id) : undefined
  if (input.id && !existing) throw new Error('要修改的实例已经不在了')

  const token = input.token.trim()
  let tokenEnc = existing?.tokenEnc ?? ''
  if (token) {
    // 拿不到系统加密能力时直接拒绝，绝不退化成明文落盘。
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统不提供加密存储（safeStorage 不可用），已拒绝保存 Token')
    }
    tokenEnc = safeStorage.encryptString(token).toString('base64')
  }
  if (!tokenEnc) {
    throw new Error('还没有填 API Token。Jenkins 的密码登录走不通，要在个人设置里生成一个')
  }

  const record: StoredInstance = {
    id: existing?.id ?? randomUUID(),
    name,
    url,
    username,
    tokenEnc,
    allowInsecureTls: Boolean(input.allowInsecureTls)
  }

  const next = existing
    ? items.map((item) => (item.id === existing.id ? record : item))
    : [...items, record]
  await writeAll(next)
  // 地址或账号变了，旧 crumb 与证书放行记录都要作废。
  crumbCache.delete(record.id)
  configuredSessions.delete(record.id)
  return next.map(toPublic)
}

export async function removeInstance(id: string): Promise<JenkinsInstance[]> {
  const items = await readAll()
  const next = items.filter((item) => item.id !== id)
  await writeAll(next)
  stopAllWatching(id)
  crumbCache.delete(id)
  configuredSessions.delete(id)
  return next.map(toPublic)
}

/* ---------- 内部：带 token 的实例 ---------- */

interface Resolved {
  id: string
  url: string
  username: string
  token: string
  allowInsecureTls: boolean
}

async function resolve(id: string): Promise<Resolved> {
  const item = (await readAll()).find((entry) => entry.id === id)
  if (!item) throw new Error('找不到这个 Jenkins 实例，先在上面选一个')
  if (!item.tokenEnc) throw new Error('这个实例还没有保存 Token')

  let token: string
  try {
    token = safeStorage.decryptString(Buffer.from(item.tokenEnc, 'base64'))
  } catch {
    // 换过 Windows 账号或系统凭据被重置时会解不开。
    throw new Error('Token 解不开（系统凭据变了），请重新填写一次')
  }
  return {
    id: item.id,
    url: item.url,
    username: item.username,
    token,
    allowInsecureTls: item.allowInsecureTls
  }
}

/**
 * 目标 URL 必须落在实例地址之下。
 *
 * Jenkins 返回的 job url 都是绝对地址，页面只是原样回传；这条校验挡的是
 * 「渲染进程自己编一个外部地址，让主进程带着 token 去请求」。
 */
function assertWithin(inst: Resolved, target: string): string {
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    throw new Error('目标地址不是合法的 URL')
  }
  const base = new URL(`${inst.url}/`)
  if (parsed.origin !== base.origin) {
    throw new Error(`地址不属于该实例（${inst.url}），已拒绝请求`)
  }

  /*
   * 路径按「目录边界」比，不是裸 startsWith。
   * 实例在 /jenkins 时，裸前缀会把 /jenkins-evil 也算成自己人。
   * 统一在末尾补 `/` 再比，`/jenkins` 与 `/jenkins/job/x` 都能过，
   * `/jenkinsfoo` 过不去。
   */
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`
  const targetPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`
  if (!targetPath.startsWith(basePath)) {
    throw new Error(`地址不属于该实例（${inst.url}），已拒绝请求`)
  }
  return parsed.toString()
}

/* ---------- HTTP ---------- */

interface Reply {
  status: number
  headers: Record<string, string>
  body: string
}

/** 已经装过证书回调的实例，避免每次请求都重装一遍。 */
const configuredSessions = new Set<string>()

function sessionOf(inst: Resolved): Electron.Session {
  const sess = session.fromPartition(`persist:jenkins-${inst.id}`)
  if (configuredSessions.has(inst.id)) return sess
  configuredSessions.add(inst.id)

  const host = new URL(inst.url).hostname
  sess.setCertificateVerifyProc((request, callback) => {
    /*
     * 只有「用户明确勾了允许自签」且主机名与实例一致时才放行。
     * 其余一律 -3（走系统默认校验），不是把整台机器的 TLS 校验关掉。
     */
    if (inst.allowInsecureTls && request.hostname === host) {
      callback(0)
      return
    }
    callback(-3)
  })
  return sess
}

function describe(error: unknown, inst: Resolved): string {
  const text = error instanceof Error ? error.message : String(error)

  /*
   * Electron 的 net 模块报的是 Chromium 的网络错误码（net::ERR_xxx），
   * 不是 Node 的 ECONNREFUSED 那一套。两种都认，否则用户只会看到
   * 一句「net::ERR_CONNECTION_REFUSED」，看不出该去查什么。
   */
  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE/i.test(text)) {
    return `连不上 ${inst.url}，检查地址、端口和 VPN`
  }
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/i.test(text)) {
    return `域名解析失败：${inst.url}`
  }
  if (/ETIMEDOUT|timeout|aborted|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i.test(text)) {
    return '请求超时，内网可能要走代理，或者机器太慢'
  }
  if (/CERT|self.signed|unable to verify|ERR_CERT|ERR_SSL/i.test(text)) {
    return '证书不受信任。内网自签证书可在实例设置里勾选「允许自签证书」'
  }
  if (/ERR_PROXY|PROXY_CONNECTION_FAILED/i.test(text)) {
    return '代理连不上。检查系统代理设置，或者先把代理关掉试试'
  }
  if (/ERR_INTERNET_DISCONNECTED/i.test(text)) {
    return '这台机器现在没有网络'
  }
  /*
   * Chromium 拒绝访问一批「不安全端口」（1、22、25、6000 等），
   * 常见于把 Jenkins 挂在 22 或其它被拉黑的端口上。原样吐出去没人看得懂。
   */
  if (/ERR_UNSAFE_PORT/i.test(text)) {
    return `${inst.url} 用的是 Chromium 禁用的端口。换一个端口，或者让 Jenkins 走 80/443`
  }
  if (/ERR_INVALID_URL|ERR_UNKNOWN_URL_SCHEME/i.test(text)) {
    return '地址格式不对，要形如 http://主机:端口/路径'
  }
  return text
}

/** 超时后 abort。net.request 的 abort 会触发 error 事件，统一走 reject。 */
function request(
  inst: Resolved,
  target: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: string
    timeoutMs?: number
  } = {}
): Promise<Reply> {
  const url = assertWithin(inst, target)
  const method = init.method ?? 'GET'
  const timeoutMs = init.timeoutMs ?? 15_000

  return new Promise<Reply>((resolvePromise, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }

    const req = net.request({
      url,
      method,
      session: sessionOf(inst),
      // Jenkins 的 remember-me 和反向代理的 sticky cookie 都靠这个 session 的 Cookie 罐。
      useSessionCookies: true,
      redirect: 'follow'
    })

    const basic = Buffer.from(`${inst.username}:${inst.token}`).toString('base64')
    req.setHeader('Authorization', `Basic ${basic}`)
    req.setHeader('Accept', 'application/json')
    for (const [key, value] of Object.entries(init.headers ?? {})) {
      req.setHeader(key, value)
    }

    const timer = setTimeout(() => {
      req.abort()
      finish(() => reject(new Error('请求超时')))
    }, timeoutMs)

    req.on('response', (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        clearTimeout(timer)
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value === 'string') headers[key.toLowerCase()] = value
          else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(', ')
        }
        finish(() =>
          resolvePromise({
            status: response.statusCode,
            headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        )
      })
      response.on('error', (error) => {
        clearTimeout(timer)
        finish(() => reject(new Error(describe(error, inst))))
      })
    })

    req.on('error', (error) => {
      clearTimeout(timer)
      finish(() => reject(new Error(describe(error, inst))))
    })

    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

/** 把 HTTP 状态码翻成人话。原文通常只有一行英文，不如直接说清楚。 */
function assertOk(reply: Reply, what: string): void {
  if (reply.status >= 200 && reply.status < 300) return
  if (reply.status === 401) throw new Error(`${what}：账号或 Token 不对（401）`)
  if (reply.status === 403) throw new Error(`${what}：这个 Token 没有权限（403）`)
  if (reply.status === 404) throw new Error(`${what}：job 不存在或已被删（404）`)
  if (reply.status >= 500) throw new Error(`${what}：Jenkins 自己出错了（${reply.status}）`)
  throw new Error(`${what}：HTTP ${reply.status}`)
}

function parseJson(reply: Reply, what: string): unknown {
  try {
    return JSON.parse(reply.body) as unknown
  } catch {
    throw new Error(`${what}：返回的不是 JSON，可能被登录页或代理拦了`)
  }
}

/* ---------- CSRF crumb ---------- */

const crumbCache = new Map<string, { field: string; value: string }>()

async function crumb(inst: Resolved): Promise<{ field: string; value: string } | null> {
  const cached = crumbCache.get(inst.id)
  if (cached) return cached

  let reply: Reply
  try {
    reply = await request(inst, `${inst.url}/crumbIssuer/api/json`)
  } catch {
    // 取不到就当不需要 crumb，让 POST 自己去试。403 时会再回来清缓存重试一次。
    return null
  }

  /*
   * 404 = 关掉了 CSRF 防护；403 = 这个 Token 没有读 crumbIssuer 的权限
   * （自定义授权策略下常见，但 job 本身是能访问的）。
   * 两种情况都不能让整条流程失败 —— 先不带 crumb 发，让 Jenkins 自己判断。
   */
  if (reply.status === 404 || reply.status === 403) return null

  assertOk(reply, '取 CSRF crumb')
  const data = parseJson(reply, '取 CSRF crumb') as {
    crumbRequestField?: string
    crumb?: string
  }
  if (!data.crumb || !data.crumbRequestField) return null
  const result = { field: data.crumbRequestField, value: data.crumb }
  crumbCache.set(inst.id, result)
  return result
}

/** POST 一律带 crumb；403 时清缓存重试一次（crumb 会随会话过期）。 */
async function post(inst: Resolved, target: string, body?: string): Promise<Reply> {
  const send = async (): Promise<Reply> => {
    const token = await crumb(inst)
    const headers: Record<string, string> = token ? { [token.field]: token.value } : {}
    if (body !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }
    return request(inst, target, { method: 'POST', headers, body })
  }
  const first = await send()
  if (first.status !== 403) return first
  crumbCache.delete(inst.id)
  return send()
}

/* ---------- job 与参数 ---------- */

function isFolder(klass: string): boolean {
  return /Folder|MultiBranchProject|OrganizationFolder/i.test(klass)
}

/** 目录 URL 与 job URL 在 Jenkins 里都以 `/` 结尾，拼 api/json 时不能多一个斜杠。 */
function jsonUrl(base: string, tree: string): string {
  const url = new URL('api/json', base.endsWith('/') ? base : `${base}/`)
  url.searchParams.set('tree', tree)
  return url.toString()
}

export async function jobs(id: string, folderUrl?: string): Promise<JenkinsJob[]> {
  const inst = await resolve(id)
  return listJobs(inst, folderUrl)
}

/**
 * 列一个 job 的最近构建记录。
 *
 * 只读，一个 tree 查询拿完。用 `builds[...]{0,N}` 取最近 N 次，
 * 解析与容错在 jenkins-parse.ts（那边不 import electron，能单测）。
 *
 * 日志不在这里拿：点开某一次时走 buildLog（同样是只读），
 * 不复用 watch —— watch 会重启跟进循环，打断正在跑的那次。
 */
export async function builds(
  id: string,
  jobUrl: string,
  limit = BUILD_HISTORY_DEFAULT
): Promise<JenkinsBuildsResult> {
  const inst = await resolve(id)
  const base = assertWithin(inst, jobUrl).replace(/\/+$/, '')
  const count = clampBuildLimit(limit)

  const reply = await request(
    inst,
    jsonUrl(base, `builds[number,result,building,timestamp,duration]{0,${count}}`)
  )
  assertOk(reply, '列构建记录')
  return parseBuilds(parseJson(reply, '列构建记录'), count)
}

/**
 * 列一层的 job，复用已解析的实例。
 *
 * 搜索要遍历几百个文件夹，每个都走一次 resolve 就是几百次
 * safeStorage 解密 —— 没必要，实例在这期间不会变。
 *
 * 带上 `lastBuild[number,result,building]`：这样列表就能直接看出
 * 哪个 job 正在被别人构建、上次成功还是失败，不用点进去。
 * 一个 tree 查询拿完，不额外发请求。
 */
async function listJobs(inst: Resolved, folderUrl?: string): Promise<JenkinsJob[]> {
  const base = folderUrl ? assertWithin(inst, folderUrl) : `${inst.url}/`

  const reply = await request(
    inst,
    jsonUrl(base, 'jobs[name,url,color,_class,lastBuild[number,result,building]]')
  )
  assertOk(reply, '列 job')
  const data = parseJson(reply, '列 job') as {
    jobs?: {
      name?: string
      url?: string
      color?: string
      _class?: string
      lastBuild?: { number?: number; result?: string | null; building?: boolean } | null
    }[]
  }

  return (data.jobs ?? [])
    .filter((item) => typeof item.name === 'string' && typeof item.url === 'string')
    .map((item) => {
      const last = item.lastBuild ?? null
      return {
        name: item.name as string,
        url: item.url as string,
        color: item.color ?? 'notbuilt',
        folder: isFolder(item._class ?? ''),
        // 文件夹没有 lastBuild，恒为 false。
        building: last?.building === true,
        lastNumber: typeof last?.number === 'number' ? last.number : null,
        lastResult: last?.result ?? null
      }
    })
}

/**
 * 跨层级搜索 job。
 *
 * 逐层浏览适合「我知道它在哪个文件夹」，搜索适合「我只记得名字」。
 * 后者必须把整棵树走一遍，所以要有上限：Jenkins 实例上千个 job 时
 * 无界遍历会让页面转很久，也可能把对方服务器压出问题。
 *
 * 三个约束：
 *   1. 广度优先，浅的先出 —— 人更可能在浅层找东西。
 *   2. 并发 4 个文件夹，再多就是在给 Jenkins 添堵。
 *   3. 命中上限就停，并在结果里说明「没找完」，不要假装搜全了。
 */
const SEARCH_FOLDER_LIMIT = 300
const SEARCH_HIT_LIMIT = 200
const SEARCH_CONCURRENCY = 4

export async function search(id: string, keyword: string): Promise<JenkinsSearchResult> {
  const inst = await resolve(id)
  const needle = keyword.trim().toLowerCase()
  if (!needle) return { items: [], truncated: false, visitedFolders: 0 }

  const hits: JenkinsJobHit[] = []
  let visitedFolders = 0
  let truncated = false

  /** 待展开的文件夹队列。根目录用空 path 表示。 */
  const queue: { url: string; path: string }[] = [{ url: '', path: '' }]

  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      if (hits.length >= SEARCH_HIT_LIMIT || visitedFolders >= SEARCH_FOLDER_LIMIT) {
        truncated = true
        return
      }
      const next = queue.shift()
      if (!next) return
      visitedFolders += 1

      let listed: JenkinsJob[]
      try {
        listed = await listJobs(inst, next.url || undefined)
      } catch {
        // 单个文件夹没权限读不该让整次搜索失败，跳过继续走别的。
        continue
      }

      for (const job of listed) {
        const path = next.path ? `${next.path}/${job.name}` : job.name
        if (job.name.toLowerCase().includes(needle)) {
          hits.push({ ...job, path })
          if (hits.length >= SEARCH_HIT_LIMIT) {
            truncated = true
            return
          }
        }
        if (job.folder) queue.push({ url: job.url, path })
      }
    }
  }

  await Promise.all(Array.from({ length: SEARCH_CONCURRENCY }, () => worker()))
  return { items: hits, truncated, visitedFolders }
}

/**
 * 只校验连接。
 *
 * 和列 job 的区别：不关心 job 有几个，只想确认「地址、账号、Token 三者对得上」。
 * 用 /me/api/json 而不是 /api/json：前者要的是「这个人存在」，后者在只给了
 * Overall/Read 之外权限的账号上可能回一个空 jobs 列表，看起来像连接失败。
 */
export async function testConnection(id: string): Promise<{ jobCount: number }> {
  const inst = await resolve(id)

  const me = await request(inst, `${inst.url}/me/api/json?tree=id,fullName`)
  assertOk(me, '验证账号')

  const root = await request(inst, jsonUrl(`${inst.url}/`, 'jobs[name]'))
  assertOk(root, '读根目录')
  const data = parseJson(root, '读根目录') as { jobs?: unknown[] }
  return { jobCount: Array.isArray(data.jobs) ? data.jobs.length : 0 }
}

interface RawParam {
  name?: string
  type?: string
  description?: string
  defaultParameterValue?: { value?: unknown } | null
  choices?: string[] | string | null
}

function kindOf(type: string): JenkinsParamKind {
  if (/BooleanParameter/i.test(type)) return 'boolean'
  if (/ChoiceParameter/i.test(type)) return 'choice'
  if (/PasswordParameter/i.test(type)) return 'password'
  if (/TextParameter/i.test(type)) return 'text'
  // 认不出的类型（File / Git / Run / Extended Choice ...）降级成单行输入，
  // 不报错也不隐藏 —— 用户至少还能手填。
  return 'string'
}

function choicesOf(raw: RawParam): string[] {
  // 不同插件给的是数组，老版本给的是换行分隔的字符串。
  if (Array.isArray(raw.choices)) return raw.choices.filter((item) => typeof item === 'string')
  if (typeof raw.choices === 'string') {
    return raw.choices.split(/\r?\n/).filter((item) => item.length > 0)
  }
  return []
}

export async function params(id: string, jobUrl: string): Promise<JenkinsParam[]> {
  const inst = await resolve(id)
  const reply = await request(
    inst,
    jsonUrl(
      assertWithin(inst, jobUrl),
      'property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]]'
    )
  )
  assertOk(reply, '读 job 参数')
  const data = parseJson(reply, '读 job 参数') as {
    property?: { parameterDefinitions?: RawParam[] }[]
  }

  const definitions: RawParam[] = []
  for (const property of data.property ?? []) {
    for (const def of property.parameterDefinitions ?? []) definitions.push(def)
  }

  return definitions
    .filter((def) => typeof def.name === 'string' && def.name)
    .map((def) => {
      const type = def.type ?? 'StringParameterDefinition'
      const kind = kindOf(type)
      const choices = choicesOf(def)
      const raw = def.defaultParameterValue?.value
      const fallback = kind === 'boolean' ? 'false' : (choices[0] ?? '')
      return {
        name: def.name as string,
        kind,
        type,
        description: def.description ?? '',
        defaultValue: raw === undefined || raw === null ? fallback : String(raw),
        choices
      }
    })
}

/* ---------- 触发与跟进 ---------- */

export interface WatchSink {
  onBuild: (state: JenkinsBuildState) => void
  onLog: (chunk: JenkinsLogChunk) => void
}

interface Watch {
  token: number
  stopped: boolean
  timer: NodeJS.Timeout | null
  /** 等待中的 sleep。停止时要立刻叫醒，否则循环会挂在那里。 */
  wake: (() => void) | null
  /** 这条循环跟的是哪个 job。 */
  jobUrl: string
  /**
   * 这条循环跟的是哪一次构建。
   *
   * 排队阶段还没号时为 null。页面用它判断「当前 tab 跟的是不是
   * 历史列表里我点开的那一次」，也用来在列表里高亮正在跑的那一行。
   */
  number: number | null
  /** 已收到的日志，切回来时能补上。 */
  log: string
  /** 最近一次推出去的状态。 */
  state: JenkinsBuildState
}

/**
 * 跟进循环按 job 存，不按实例存。
 *
 * 早先是 `Map<实例id, Watch>`，一个实例只能跟一条，切 job 时还得主动停掉。
 * 后果是：切走之后没人轮询，构建结束不推事件、不弹通知；切回来日志也空了。
 * 而「点了构建去看别的」恰恰是最常见的用法。
 *
 * 现在 key 是 `实例id + jobUrl`，每条循环独立活着，界面按需订阅。
 */
const watches = new Map<string, Watch>()
/** 每次 watch 递增，旧循环看到不一致就退出。 */
const tokens = new Map<string, number>()

function watchKey(instanceId: string, jobUrl: string): string {
  return `${instanceId}\u0000${jobUrl.replace(/\/+$/, '')}`
}

function nextToken(key: string): number {
  const value = (tokens.get(key) ?? 0) + 1
  tokens.set(key, value)
  return value
}

/**
 * 停掉某个 job 的跟进。
 *
 * 只标记 stopped 并唤醒等待中的 sleep，**不删条目**：用户点「停止跟进」
 * 之后往往还想看已经收到的日志，切走再切回来也该还在。
 * 条目由下一次 follow 覆盖，或者删实例时统一清掉。
 */
export function stopWatching(instanceId: string, jobUrl: string): void {
  const key = watchKey(instanceId, jobUrl)
  const current = watches.get(key)
  if (current) {
    current.stopped = true
    if (current.timer) clearTimeout(current.timer)
    current.wake?.()
    current.timer = null
    current.wake = null
  }
  // 让在途的循环看到 token 变化后自行退出。
  nextToken(key)
}

/** 停掉某个实例下所有 job 的跟进，并清掉条目（删实例时用）。 */
export function stopAllWatching(instanceId: string): void {
  for (const [key, watch] of [...watches]) {
    if (key.startsWith(`${instanceId}\u0000`)) {
      watch.stopped = true
      if (watch.timer) clearTimeout(watch.timer)
      watch.wake?.()
      watches.delete(key)
      nextToken(key)
    }
  }
}

/**
 * 某个 job 当前的跟进状态与日志。
 *
 * 页面切回来时用它恢复现场 —— 否则日志只在内存里推过一次，切走就没了。
 * 同时告诉页面这条循环是不是还活着，页面据此决定要不要继续显示「构建中」。
 */
export function snapshot(
  instanceId: string,
  jobUrl: string
): { state: JenkinsBuildState; log: string; live: boolean; number: number | null } | null {
  const entry = watches.get(watchKey(instanceId, jobUrl))
  if (!entry) return null
  return { state: entry.state, log: entry.log, live: !entry.stopped, number: entry.number }
}

/** 主进程里每个 job 最多留这么多日志字符。页面侧也有一份同样的上限。 */
const LOG_LIMIT = 400_000

/** 追加日志并裁掉头部，避免长构建把内存吃满。 */
function appendWatchLog(entry: Watch, chunk: string): void {
  entry.log += chunk
  if (entry.log.length > LOG_LIMIT) entry.log = entry.log.slice(-LOG_LIMIT)
}

const QUEUE_POLL_MS = 1500
const BUILD_POLL_MS = 2000
/** 排队最多等 10 分钟，构建最多跟 2 小时。超了就停，不无限轮询。 */
const QUEUE_LIMIT_MS = 10 * 60 * 1000
const BUILD_LIMIT_MS = 2 * 60 * 60 * 1000

const idle: JenkinsBuildState = {
  phase: 'idle',
  queueWhy: null,
  queueId: null,
  number: null,
  result: null,
  durationMs: null,
  estimatedMs: null,
  error: null
}

function stateOf(partial: Partial<JenkinsBuildState>): JenkinsBuildState {
  return { ...idle, ...partial }
}

/**
 * 把 Jenkins 的 result 翻成中文。
 *
 * ABORTED 单独说「被中止」：它既可能是这里点的中止，也可能是网页上点的，
 * 或者构建超时被杀 —— 统一说成「失败」会让人以为是代码问题。
 */
function resultText(result: string): string {
  if (result === 'ABORTED') return '构建被中止'
  if (result === 'UNSTABLE') return '构建不稳定：有测试失败，但没到整体失败'
  if (result === 'NOT_BUILT') return '构建没有执行（上游没成功，或者被跳过）'
  if (result === 'FAILURE') return '构建失败，展开日志看哪一步挂了'
  return `构建结束：${result}`
}

/** 从触发响应里取 queue id。Jenkins 回 201 + Location: .../queue/item/<n>/ */
function queueIdOf(reply: Reply): number | null {
  const match = (reply.headers['location'] ?? '').match(/\/queue\/item\/(\d+)/)
  return match ? Number(match[1]) : null
}

export async function build(
  id: string,
  jobUrl: string,
  values: Record<string, string>,
  sink: WatchSink
): Promise<JenkinsBuildState> {
  const inst = await resolve(id)
  const base = assertWithin(inst, jobUrl).replace(/\/+$/, '')
  const hasParams = Object.keys(values).length > 0
  // 参数走 POST 表单体，不拼查询串：Text 参数可能有几千字，拼进 URL 会被
  // 代理或 Jenkins 自己按长度截断。Jenkins 的 buildWithParameters 两种都收。
  const body = hasParams ? new URLSearchParams(values).toString() : ''
  const target = hasParams ? `${base}/buildWithParameters` : `${base}/build`

  /*
   * 先记下触发前的最后一次构建号。
   *
   * Jenkins 正常会回 201 + Location 给出排队号，但反向代理改写响应头时
   * Location 可能丢。那时只能靠「lastBuild 变成新号了」来认领这次构建，
   * 而不知道触发前的号就会认成上一次的构建。
   */
  const previous = await lastBuildNumber(inst, base)

  const reply = await post(inst, target, body)
  assertOk(reply, '触发构建')

  const queueId = queueIdOf(reply)
  const initial = stateOf({ phase: queueId ? 'queue' : 'running', queueId })
  sink.onBuild(initial)

  void follow(inst, base, queueId, null, previous, sink)
  return initial
}

/** 当前最后一次构建的号。读不到就是 null，不影响后续流程。 */
async function lastBuildNumber(inst: Resolved, jobUrl: string): Promise<number | null> {
  try {
    const reply = await request(inst, jsonUrl(jobUrl, 'lastBuild[number]'))
    if (reply.status >= 400) return null
    const data = parseJson(reply, '查最近一次构建') as { lastBuild?: { number?: number } }
    return typeof data.lastBuild?.number === 'number' ? data.lastBuild.number : null
  } catch {
    return null
  }
}

/** 手动跟进某个构建号（页面重开、或点历史里的某次构建时用）。 */
export async function watch(
  id: string,
  jobUrl: string,
  number: number | null,
  sink: WatchSink
): Promise<void> {
  const inst = await resolve(id)
  const base = assertWithin(inst, jobUrl).replace(/\/+$/, '')
  void follow(inst, base, null, number, null, sink)
}

/** 读一次构建日志时的上限，和跟进循环保持一致。 */
const BUILD_LOG_LIMIT = 400_000
/** 增量拉取最多几轮。已结束的构建一般一两轮就到底。 */
const BUILD_LOG_ROUNDS = 60

/**
 * 读一次构建的完整日志（只读，不启动跟进循环）。
 *
 * 为什么不复用 watch：follow 开头会 stopWatching 同一个 job 的循环。
 * 用户在构建进行中去点历史里的旧构建，就会把正在跑的实时跟进杀掉 ——
 * 构建结束不通知、日志也断了，这恰恰是原代码费劲避免的事。
 *
 * 历史构建已经结束，日志是静态的，一次拉完即可，没有轮询的必要。
 * 若这次其实还在跑，返回 building 让页面切回实时，而不是在这里跟。
 */
export async function buildLog(
  id: string,
  jobUrl: string,
  number: number
): Promise<JenkinsBuildLog> {
  const inst = await resolve(id)
  if (!Number.isInteger(number) || number <= 0) throw new Error('构建号不合法')
  const base = assertWithin(inst, jobUrl).replace(/\/+$/, '')
  const buildUrl = `${base}/${number}`

  const info = await request(inst, jsonUrl(buildUrl, 'building,result,duration,estimatedDuration'))
  assertOk(info, '查构建状态')
  const data = parseJson(info, '查构建状态') as {
    building?: boolean
    result?: string | null
    duration?: number
    estimatedDuration?: number
  }

  const building = data.building === true
  const state = stateOf({
    phase: building ? 'running' : data.result === 'SUCCESS' ? 'done' : 'failed',
    number,
    result: data.result ?? null,
    durationMs: typeof data.duration === 'number' ? data.duration : null,
    estimatedMs: typeof data.estimatedDuration === 'number' ? data.estimatedDuration : null
  })

  // 还在跑就别拉了：日志不完整，而且页面应该看实时
  if (building) return { state, log: '', building: true }

  let text = ''
  let cursor = 0
  for (let round = 0; round < BUILD_LOG_ROUNDS; round++) {
    const reply = await request(inst, `${buildUrl}/logText/progressiveText?start=${cursor}`, {
      timeoutMs: 20_000
    })
    // 没有日志（构建被跳过之类）不是错误
    if (reply.status >= 400) break

    text += reply.body
    if (text.length > BUILD_LOG_LIMIT) {
      text = text.slice(-BUILD_LOG_LIMIT)
      break
    }

    const sizeHeader = reply.headers['x-text-size']
    if (sizeHeader !== undefined) {
      const size = Number(sizeHeader)
      // 同上：缺 header 时别把游标打回 0，否则会把整份日志重拉一遍
      if (Number.isFinite(size) && size >= cursor) cursor = size
    }
    if (reply.headers['x-more-data'] !== 'true') break
  }

  return { state, log: text, building: false }
}

/**
 * 后台循环：排队 -> 构建 -> 结束。
 *
 * 循环按「实例 + job」独立存活，一个实例下可以同时跟多个 job。切到别的 job
 * 不会停掉这里的轮询 —— 否则构建结束就没人知道，通知和日志都会丢。
 * 循环里每一步都先检查 token，避免停止后旧循环还残留一步请求。
 */
async function follow(
  inst: Resolved,
  jobUrl: string,
  queueId: number | null,
  knownNumber: number | null,
  previousNumber: number | null,
  sink: WatchSink
): Promise<void> {
  const key = watchKey(inst.id, jobUrl)

  // 先把同一个 job 的上一条循环停干净，再登记新的。
  stopWatching(inst.id, jobUrl)
  const token = nextToken(key)
  const entry: Watch = {
    token,
    stopped: false,
    timer: null,
    wake: null,
    jobUrl,
    number: knownNumber,
    log: '',
    state: stateOf({})
  }
  watches.set(key, entry)

  /** 推状态的同时记进 entry，切回来能恢复。 */
  const publish = (state: JenkinsBuildState): void => {
    entry.state = state
    sink.onBuild(state)
  }

  const alive = (): boolean => !entry.stopped && watches.get(key)?.token === token

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        if (entry.timer) clearTimeout(entry.timer)
        entry.timer = null
        entry.wake = null
        resolve()
      }
      entry.wake = done
      entry.timer = setTimeout(done, ms)
    })

  const startedAt = Date.now()
  let number = knownNumber
  let logOffset = 0
  /** 第一次推日志时让界面清空旧内容 —— 新的一次构建不该接着上一次的尾巴。 */
  let firstLog = true

  try {
    /* ---- 排队阶段 ---- */
    if (number === null) {
      let polls = 0
      while (alive()) {
        if (Date.now() - startedAt > QUEUE_LIMIT_MS) {
          publish(stateOf({ phase: 'failed', error: '排队超过 10 分钟，先不跟了' }))
          return
        }

        if (queueId === null) {
          /*
           * 少数插件或反向代理不回 Location，退化成看 lastBuild。
           * 必须等它比触发前的号大，否则会认成上一次的构建（跟进一个早就结束的构建，
           * 页面上表现为「点了构建立刻就成功」）。
           */
          if (polls++ > 20) {
            publish(
              stateOf({ phase: 'failed', error: '没拿到排队号，也不知道构建号，请到网页上看一眼' })
            )
            return
          }
          const last = await lastBuildNumber(inst, jobUrl)
          if (!alive()) return
          if (typeof last === 'number' && (previousNumber === null || last > previousNumber)) {
            number = last
            break
          }
          await sleep(QUEUE_POLL_MS)
          continue
        }

        const reply = await request(
          inst,
          `${inst.url}/queue/item/${queueId}/api/json?tree=executable[number],why,cancelled`
        )
        if (!alive()) return
        assertOk(reply, '查排队状态')
        const data = parseJson(reply, '查排队状态') as {
          executable?: { number?: number } | null
          why?: string | null
          cancelled?: boolean
        }
        if (data.cancelled) {
          publish(stateOf({ phase: 'failed', error: '排队被取消了（可能有人手动取消）' }))
          return
        }
        const next = data.executable?.number
        if (typeof next === 'number') {
          number = next
          break
        }
        publish(stateOf({ phase: 'queue', queueWhy: data.why ?? null, queueId }))
        await sleep(QUEUE_POLL_MS)
      }
    }

    if (!alive()) return
    if (number === null) {
      publish(stateOf({ phase: 'failed', error: '没拿到构建号' }))
      return
    }

    /* ---- 构建阶段 ---- */
    // 号码到这里才确定（排队阶段可能刚拿到），补记进条目，页面靠它认领
    entry.number = number
    const buildUrl = `${jobUrl}/${number}`
    publish(stateOf({ phase: 'running', number }))

    while (alive()) {
      if (Date.now() - startedAt > BUILD_LIMIT_MS) {
        publish(
          stateOf({ phase: 'failed', number, error: '跟进超过 2 小时，先不跟了；构建本身还在跑' })
        )
        return
      }

      const info = await request(
        inst,
        jsonUrl(buildUrl, 'building,result,duration,estimatedDuration')
      )
      if (!alive()) return
      assertOk(info, '查构建状态')
      const data = parseJson(info, '查构建状态') as {
        building?: boolean
        result?: string | null
        duration?: number
        estimatedDuration?: number
      }

      /* 日志与状态并行推进：日志跟得上才看得出卡在哪一步。 */
      const pulled = await pullLog(inst, buildUrl, logOffset, alive)
      if (!alive()) return
      if (pulled && pulled.chunk) {
        appendWatchLog(entry, pulled.chunk)
        sink.onLog({ chunk: pulled.chunk, reset: firstLog })
        firstLog = false
        logOffset = pulled.size
      } else if (pulled) {
        logOffset = pulled.size
      }

      if (data.building === false) {
        const result = data.result ?? 'UNKNOWN'
        publish(
          stateOf({
            phase: result === 'SUCCESS' ? 'done' : 'failed',
            number,
            result,
            durationMs: data.duration ?? null,
            estimatedMs: data.estimatedDuration ?? null,
            error: result === 'SUCCESS' ? null : resultText(result)
          })
        )
        return
      }

      publish(
        stateOf({
          phase: 'running',
          number,
          durationMs: data.duration ?? null,
          estimatedMs: data.estimatedDuration ?? null
        })
      )
      await sleep(BUILD_POLL_MS)
    }
  } catch (error) {
    if (!alive()) return
    publish(
      stateOf({
        phase: 'failed',
        number,
        error: error instanceof Error ? error.message : '跟进失败'
      })
    )
  } finally {
    /*
     * 循环结束不删条目，只标记。
     *
     * 删掉的话，切走再切回来就恢复不了现场：日志和最终状态全没了，
     * 页面看起来像「什么都没发生过」。保留一份在内存里，供 jenkinsRestore
     * 取用；条目数按实例 + job 计，量很小，不需要淘汰。
     */
    if (watches.get(key)?.token === token) {
      const kept = watches.get(key)
      if (kept) {
        kept.stopped = true
        kept.timer = null
        kept.wake = null
      }
    }
  }
}

/**
 * 增量取日志。
 *
 * progressiveText 用 `start` 游标：响应头 `X-Text-Size` 是新的位置，
 * `X-More-Data: true` 表示还有积压，立刻再取一次能追上正在狂刷的构建。
 */
async function pullLog(
  inst: Resolved,
  buildUrl: string,
  offset: number,
  alive: () => boolean
): Promise<{ chunk: string; size: number } | null> {
  let chunk = ''
  let cursor = offset
  for (let round = 0; round < 5; round++) {
    const reply = await request(inst, `${buildUrl}/logText/progressiveText?start=${cursor}`, {
      timeoutMs: 20_000
    })
    if (!alive()) return null
    // 构建还没产出日志时是 404，不算错误，下一轮再试。
    if (reply.status >= 400) return chunk ? { chunk, size: cursor } : null

    chunk += reply.body
    /*
     * 只有真的带了 X-Text-Size 才更新游标。
     * 少了这个判断，header 缺失时 Number('') 是 0，游标会被打回起点，
     * 下一轮就把整份日志重新拉一遍（越拉越长，永远追不上）。
     */
    const sizeHeader = reply.headers['x-text-size']
    if (sizeHeader !== undefined) {
      const size = Number(sizeHeader)
      if (Number.isFinite(size) && size >= cursor) cursor = size
    }
    if (reply.headers['x-more-data'] !== 'true') break
  }
  return { chunk, size: cursor }
}

export async function abort(id: string, jobUrl: string, number: number): Promise<void> {
  const inst = await resolve(id)
  if (!Number.isInteger(number) || number <= 0) throw new Error('构建号不合法')
  const base = assertWithin(inst, jobUrl).replace(/\/+$/, '')
  const reply = await post(inst, `${base}/${number}/stop`)
  assertOk(reply, '中止构建')
}
