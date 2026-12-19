import type { PortProcess, ProcessTreeNode } from '../shared/contract'

/**
 * 进程树。
 *
 * 输入是「监听端口的进程」加「整机进程表」两份扁平数据，输出是可以直接渲染的树。
 *
 * 三件事必须在这里做掉，不能指望 PowerShell：
 *   1. 孤儿：父进程先退出时 ParentProcessId 指向一个已经不存在的 PID。
 *      这些节点要提到顶层，不能因为找不到父亲就丢掉 —— 它们才是真正在跑的。
 *   2. 环：PID 会被复用，理论上能拼出 a→b→a。不加 visited 会无限递归。
 *   3. 剪枝：整机有几百个进程，只有「监听端口的」以及「它们的祖先链」值得显示。
 *      否则界面上全是 explorer、svchost 这种噪音。
 */

/** 扁平进程表的输入形态。字段都可能是空的，读不到就是读不到。 */
export interface FlatProcess {
  pid: number
  parentPid: number | null
  name: string
  exePath: string
  commandLine: string
}

/**
 * 从命令行里剥掉敏感参数的值。
 *
 * 启动参数里带 token / 密码很常见（`--token=abc`、`--password abc`、`-p abc`）。
 * 这些只该留在内存里给归属判断用，不能原样显示在界面上，也不进日志。
 */
const SENSITIVE = /(token|secret|password|passwd|pwd|apikey|api-key|auth|credential)/i

export function redactCommandLine(text: string): string {
  if (!text) return ''
  // 同时处理 `--key=value`、`--key value`、`-k value` 三种写法。
  return text.replace(
    /((?:^|\s)-{1,2}[A-Za-z0-9_-]*(?:token|secret|password|passwd|pwd|apikey|api-key|auth|credential)[A-Za-z0-9_-]*)(\s*=\s*|\s+)(\S+)/gi,
    (_match, flag: string, sep: string, _value: string) =>
      `${flag}${sep.includes('=') ? '=' : ' '}***`
  )
}

/** 判定一个参数名是否敏感。导出给测试用，也让归属判断能跳过这些值。 */
export function isSensitiveFlag(flag: string): boolean {
  return SENSITIVE.test(flag)
}

/**
 * 从命令行里猜出工作目录。
 *
 * 没有 cwd 可读（Windows 上取别的进程的 cwd 要读 PEB，太重），
 * 所以退回「命令行里出现的绝对路径」。取第一个存在的盘符路径即可：
 * `node D:\work\shop\scripts\dev.mjs` 的归属显然是 D:\work\shop。
 */
export function pathsInCommandLine(text: string): string[] {
  if (!text) return []
  const found = text.match(/[A-Za-z]:\\[^\s"'`]+/g) ?? []
  return found.map((item) => item.replace(/[\\/]+$/, ''))
}

/**
 * 归属判断：命令行里是否有路径落在某个项目目录下。
 *
 * 按目录边界比较，不用裸 startsWith：
 * 项目在 `D:\work\shop` 时，`D:\work\shop-legacy` 不能算作它。
 * 命中多个时取最长的那个（嵌套项目取更具体的）。
 */
export function ownerOf(commandLine: string, projects: string[]): string | null {
  const paths = pathsInCommandLine(commandLine)
  if (paths.length === 0 || projects.length === 0) return null

  const norm = (value: string): string =>
    value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  const targets = projects.map((item) => ({ raw: item, key: norm(item) }))

  let best: { raw: string; length: number } | null = null
  for (const path of paths) {
    const key = norm(path)
    for (const target of targets) {
      if (key !== target.key && !key.startsWith(`${target.key}\\`)) continue
      if (!best || target.key.length > best.length) {
        best = { raw: target.raw, length: target.key.length }
      }
    }
  }
  return best?.raw ?? null
}

/**
 * 建树。
 *
 * @param listening 监听端口的进程（来自 Get-NetTCPConnection 聚合）
 * @param flat      整机进程表（来自 Win32_Process）
 * @param projects  项目清单，用于标出「这个端口属于哪个仓库」
 *
 * 返回的顶层数组按「端口小的在前、没端口的在后」排：
 * 用户找的是 5173、3000 这些，不是某个 svchost。
 */
export function buildProcessTree(
  listening: PortProcess[],
  flat: FlatProcess[],
  projects: string[] = []
): ProcessTreeNode[] {
  const byPid = new Map<number, FlatProcess>()
  for (const item of flat) byPid.set(item.pid, item)

  const portsByPid = new Map<number, number[]>()
  for (const item of listening) portsByPid.set(item.pid, item.ports)

  /*
   * 要显示的 PID = 监听端口的进程 + 它们的祖先链。
   *
   * 走到进程表里没有的 PID 就停：那个父进程已经退出了，
   * 把它当成节点会凭空多出一个「未知进程」的顶层行。
   * 祖先链有上限：PID 复用能拼出很长的假链，加到 64 层就停。
   */
  const keep = new Set<number>()
  for (const item of listening) {
    let cursor: number | null = item.pid
    let depth = 0
    while (cursor !== null && cursor > 0 && depth < 64) {
      if (keep.has(cursor)) break
      // 自己可能不在进程表里（CIM 取不到），但监听记录里有，保留。
      // 祖先则必须真的存在，否则会凭空多出一行「未知进程」。
      const node = byPid.get(cursor)
      if (!node && cursor !== item.pid) break
      keep.add(cursor)
      if (!node) break
      cursor = node.parentPid
      depth += 1
    }
  }

  const nodes = new Map<number, ProcessTreeNode>()
  for (const pid of keep) {
    const info = byPid.get(pid)
    const listeningRow = listening.find((item) => item.pid === pid)
    const commandLine = redactCommandLine(info?.commandLine ?? listeningRow?.commandLine ?? '')
    const ports = portsByPid.get(pid) ?? []
    nodes.set(pid, {
      pid,
      parentPid: info?.parentPid ?? listeningRow?.parentPid ?? null,
      name: info?.name || listeningRow?.name || '未知进程',
      exePath: info?.exePath || listeningRow?.exePath || '',
      commandLine,
      ports,
      ownerProject: listeningRow?.ownerProject ?? ownerOf(commandLine, projects),
      listening: ports.length > 0,
      children: []
    })
  }

  /*
   * 挂到父亲下面。三种情况都当顶层：
   *   父亲不在 keep 里（已退出 / 被剪掉）、父亲就是自己、或者自己已经在环里。
   */
  const roots: ProcessTreeNode[] = []
  const attached = new Set<number>()
  for (const node of nodes.values()) {
    const parent = node.parentPid === null ? null : nodes.get(node.parentPid)
    if (!parent || parent.pid === node.pid) {
      roots.push(node)
      continue
    }
    parent.children.push(node)
    attached.add(node.pid)
  }

  // 环：a→b→a 时两个都挂上了，谁都到不了顶层，从结果里彻底消失。
  // 把这些「有父亲但没被任何顶层子树覆盖」的节点捞出来当根。
  const reachable = new Set<number>()
  const mark = (node: ProcessTreeNode, depth: number): void => {
    if (depth > 128 || reachable.has(node.pid)) return
    reachable.add(node.pid)
    for (const child of node.children) mark(child, depth + 1)
  }
  for (const root of roots) mark(root, 0)

  for (const node of nodes.values()) {
    if (reachable.has(node.pid)) continue
    // 断掉指向它的那条边，否则渲染时还会绕回去。
    const parent = node.parentPid === null ? null : nodes.get(node.parentPid)
    if (parent) parent.children = parent.children.filter((child) => child.pid !== node.pid)
    roots.push(node)
    mark(node, 0)
  }

  const weight = (node: ProcessTreeNode): number =>
    node.ports.length > 0 ? node.ports[0]! : Number.MAX_SAFE_INTEGER
  const sortTree = (list: ProcessTreeNode[]): void => {
    list.sort((a, b) => weight(a) - weight(b) || a.pid - b.pid)
    for (const item of list) sortTree(item.children)
  }
  sortTree(roots)

  void attached
  return roots
}

/** 某个节点的后代数量（不含自己）。结束前告诉用户会带走几个进程。 */
export function countDescendants(node: ProcessTreeNode): number {
  let total = 0
  for (const child of node.children) total += 1 + countDescendants(child)
  return total
}

/** 展开成扁平列表，深度优先。界面渲染缩进用。 */
export function flattenTree(
  nodes: ProcessTreeNode[],
  depth = 0
): { node: ProcessTreeNode; depth: number }[] {
  const out: { node: ProcessTreeNode; depth: number }[] = []
  for (const node of nodes) {
    out.push({ node, depth })
    out.push(...flattenTree(node.children, depth + 1))
  }
  return out
}

/**
 * 取某个 PID 及其全部后代的 PID。
 *
 * 结束整棵子树时用。顺序是「深的先、浅的后」：
 * 先杀父进程的话，子进程会立刻被重新挂到别处（Windows 上会变成孤儿），
 * 后面再按原来的 PID 去杀就找不到人了。
 */
export function subtreePids(nodes: ProcessTreeNode[], pid: number): number[] {
  const index = new Map<number, ProcessTreeNode>()
  const walk = (list: ProcessTreeNode[]): void => {
    for (const node of list) {
      index.set(node.pid, node)
      walk(node.children)
    }
  }
  walk(nodes)

  const root = index.get(pid)
  if (!root) return [pid]

  const levels: number[][] = []
  const visit = (node: ProcessTreeNode, depth: number): void => {
    if (!levels[depth]) levels[depth] = []
    levels[depth]!.push(node.pid)
    for (const child of node.children) visit(child, depth + 1)
  }
  visit(root, 0)

  const out: number[] = []
  for (let i = levels.length - 1; i >= 0; i--) out.push(...(levels[i] ?? []))
  return out
}
