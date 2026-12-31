/**
 * 窗口矩形钳制纯函数：桌面收纳盒等无边框小窗用，主进程与单测共用。
 * 不依赖 electron / DOM，坐标均为显示器工作区坐标（DIP）。
 */

export interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowMinSize {
  minWidth?: number
  minHeight?: number
}

function toInt(value: number): number {
  return Number.isFinite(value) ? Math.round(value) : 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 两个矩形的交集面积；无交集返回 0。 */
function intersectionArea(a: WindowRect, b: WindowRect): number {
  const left = Math.max(a.x, b.x)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const top = Math.max(a.y, b.y)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

/** 两个矩形中心的距离平方，用于无交集时找最近的显示器。 */
function centerDistanceSquared(a: WindowRect, b: WindowRect): number {
  const ax = a.x + a.width / 2
  const ay = a.y + a.height / 2
  const bx = b.x + b.width / 2
  const by = b.y + b.height / 2
  const dx = ax - bx
  const dy = ay - by
  return dx * dx + dy * dy
}

/** 所有工作区的并集外框：跨屏时允许窗口落在这个范围内，而不是被锁在单屏里。 */
function unionBounds(workAreas: readonly WindowRect[]): WindowRect {
  let left = workAreas[0]!.x
  let top = workAreas[0]!.y
  let right = left + workAreas[0]!.width
  let bottom = top + workAreas[0]!.height
  for (let i = 1; i < workAreas.length; i += 1) {
    const area = workAreas[i]!
    left = Math.min(left, area.x)
    top = Math.min(top, area.y)
    right = Math.max(right, area.x + area.width)
    bottom = Math.max(bottom, area.y + area.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** 完全在所有屏幕外时，按中心距离找最近的工作区。 */
function nearestWorkArea(bounds: WindowRect, workAreas: readonly WindowRect[]): WindowRect {
  let nearest = workAreas[0]!
  let nearestDistance = centerDistanceSquared(bounds, nearest)
  for (let i = 1; i < workAreas.length; i += 1) {
    const candidate = workAreas[i]!
    const distance = centerDistanceSquared(bounds, candidate)
    if (distance < nearestDistance) {
      nearest = candidate
      nearestDistance = distance
    }
  }
  return nearest
}

function clampToArea(bounds: WindowRect, area: WindowRect): WindowRect {
  const width = Math.min(bounds.width, area.width)
  const height = Math.min(bounds.height, area.height)
  return {
    x: clamp(bounds.x, area.x, area.x + area.width - width),
    y: clamp(bounds.y, area.y, area.y + area.height - height),
    width,
    height
  }
}

/**
 * 把窗口矩形钳制到桌面可见范围内。
 *
 * - 只要窗口与任意显示器工作区相交，就允许跨屏停留，只限制在所有工作区的并集外框内；
 * - 完全在所有屏幕外时，才回到中心最近的工作区；
 * - 宽高先按最小尺寸校正，再限制不超过并集外框；
 * - 坐标兼容副屏的负坐标布局。
 */
export function clampWindowBounds(
  bounds: WindowRect,
  workAreas: readonly WindowRect[],
  minSize: WindowMinSize = {}
): WindowRect {
  const minWidth = Math.max(1, toInt(minSize.minWidth ?? 1))
  const minHeight = Math.max(1, toInt(minSize.minHeight ?? 1))
  const rawWidth = Math.max(minWidth, toInt(bounds.width))
  const rawHeight = Math.max(minHeight, toInt(bounds.height))
  const rawX = toInt(bounds.x)
  const rawY = toInt(bounds.y)

  if (workAreas.length === 0) {
    return { x: rawX, y: rawY, width: rawWidth, height: rawHeight }
  }

  const union = unionBounds(workAreas)
  const sized: WindowRect = {
    x: rawX,
    y: rawY,
    width: Math.min(rawWidth, union.width),
    height: Math.min(rawHeight, union.height)
  }
  const touchesDesktop = workAreas.some((area) => intersectionArea(sized, area) > 0)
  if (!touchesDesktop) return clampToArea(sized, nearestWorkArea(sized, workAreas))

  return {
    x: clamp(sized.x, union.x, union.x + union.width - sized.width),
    y: clamp(sized.y, union.y, union.y + union.height - sized.height),
    width: sized.width,
    height: sized.height
  }
}
