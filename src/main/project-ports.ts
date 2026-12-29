import type { ProcessTreeNode, RunningProjectService } from '../shared/contract.ts'

/**
 * 把「正在运行的项目脚本」映射到它们监听端口的进程。
 *
 * 纯函数：输入脚本根 PID 与整机进程树（端口页那份），输出每个运行中项目
 * 的进程数与监听端口。根 PID 在树里找不到时（脚本刚起、还没有监听者，
 * 或树被裁剪掉了），退回按命令行路径的归属字段兜底。
 */

export interface RunningRoot {
  path: string
  script: string
  rootPid: number | null
}

function normalizePath(path: string): string {
  return path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

function findNode(pid: number | null, nodes: ProcessTreeNode[]): ProcessTreeNode | null {
  if (pid === null) return null
  for (const node of nodes) {
    if (node.pid === pid) return node
    const hit = findNode(pid, node.children)
    if (hit) return hit
  }
  return null
}

export function collectRunningPorts(
  roots: RunningRoot[],
  tree: ProcessTreeNode[]
): RunningProjectService[] {
  return roots.map((root) => {
    const ports = new Map<string, { port: number; pid: number; process: string }>()
    let processCount = 0
    const node = findNode(root.rootPid, tree)

    const addNode = (item: ProcessTreeNode): void => {
      processCount += 1
      for (const port of item.ports) {
        const key = `${port}:${item.pid}`
        if (!ports.has(key)) ports.set(key, { port, pid: item.pid, process: item.name })
      }
    }

    if (node) {
      const walk = (item: ProcessTreeNode): void => {
        addNode(item)
        for (const child of item.children) walk(child)
      }
      walk(node)
    } else {
      const wanted = normalizePath(root.path)
      const walk = (item: ProcessTreeNode): void => {
        if (item.ownerProject && normalizePath(item.ownerProject) === wanted) addNode(item)
        for (const child of item.children) walk(child)
      }
      for (const item of tree) walk(item)
    }

    return {
      path: root.path,
      script: root.script,
      rootPid: root.rootPid,
      processCount,
      ports: [...ports.values()].sort((a, b) => a.port - b.port || a.pid - b.pid)
    }
  })
}
