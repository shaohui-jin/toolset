/**
 * PID 双向映射：端口 ↔ 服务。
 *
 * 服务和端口各自的数据都在，但用户看到的是两页各半个答案：
 *   - 服务页知道「MySQL80 在跑」，不知道它占着 3306
 *   - 端口页知道「3306 被 mysqld 占着」，不知道它是 MySQL80 服务
 *
 * 两边用的是同一个 PID 空间（`Win32_Service.ProcessId` 与
 * `Get-NetTCPConnection.OwningProcess`），所以能直接串起来。
 *
 * 这个文件只做映射，不去取数据：调用方把两份列表传进来。
 * 这样它是纯函数，能被普通 node 测试。
 */

export interface ServiceRef {
  /** 服务名，例如 MySQL80。 */
  name: string
  /** 显示名，通常比服务名长。 */
  display: string
}

export interface PidMap {
  /** PID → 端口列表。 */
  portsByPid: Map<number, number[]>
  /** PID → 服务列表。**一个 PID 可能对应多个服务**，见下。 */
  servicesByPid: Map<number, ServiceRef[]>
}

/**
 * 一个 PID 对应多个服务是常态，不是异常。
 *
 * 实测本机：`RpcSs` 与 `RpcEptMapper` 共用 PID 1276，
 * `KeyIso` / `SamSs` / `VaultSvc` 共用 PID 1040。
 * 这些是 svchost 里托管多个服务的正常情形。
 *
 * 所以 servicesByPid 的值是数组，界面要全部列出来，
 * 只显示第一个会让人以为只有那一个服务。
 */
export function buildPidMap(
  listening: { pid: number; ports: number[] }[],
  services: { pid: number; name: string; display: string }[]
): PidMap {
  const portsByPid = new Map<number, number[]>()
  for (const item of listening) {
    if (item.pid <= 0 || item.ports.length === 0) continue
    const existing = portsByPid.get(item.pid) ?? []
    // 合并而不是覆盖：同一个 PID 可能分多条记录传进来。
    const merged = [...new Set([...existing, ...item.ports])].sort((a, b) => a - b)
    portsByPid.set(item.pid, merged)
  }

  const servicesByPid = new Map<number, ServiceRef[]>()
  for (const item of services) {
    // 没在运行的服务 ProcessId 是 0，不参与映射。
    if (item.pid <= 0) continue
    const list = servicesByPid.get(item.pid) ?? []
    // 同名服务去重：同一个服务可能在 32/64 位注册表里各出现一次。
    if (list.some((ref) => ref.name === item.name)) continue
    list.push({ name: item.name, display: item.display || item.name })
    servicesByPid.set(item.pid, list)
  }

  return { portsByPid, servicesByPid }
}

/** 某个 PID 占着的端口。没有时返回空数组。 */
export function portsOf(map: PidMap, pid: number): number[] {
  return map.portsByPid.get(pid) ?? []
}

/** 某个 PID 对应的服务。一个都没有时返回空数组。 */
export function servicesOf(map: PidMap, pid: number): ServiceRef[] {
  return map.servicesByPid.get(pid) ?? []
}

/**
 * 界面上显示的服务标签。
 *
 * 多个服务时用「、」连起来，超过两个截断成「A、B 等 3 个」——
 * 一行里塞五六个服务名会把端口号挤没。
 */
export function serviceLabel(map: PidMap, pid: number): string | null {
  const list = servicesOf(map, pid)
  if (list.length === 0) return null
  if (list.length === 1) return list[0]!.name
  if (list.length === 2) return `${list[0]!.name}、${list[1]!.name}`
  return `${list[0]!.name}、${list[1]!.name} 等 ${list.length} 个`
}

/** 界面上显示的端口标签。多个端口时逗号分隔。 */
export function portLabel(map: PidMap, pid: number): string | null {
  const list = portsOf(map, pid)
  if (list.length === 0) return null
  return list.join(', ')
}
