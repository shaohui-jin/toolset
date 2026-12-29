/**
 * 复制提示小窗的位置计算。
 *
 * 纯函数：输入鼠标位置、窗口尺寸、屏幕工作区，输出窗口左上角坐标。
 * 默认贴在光标右下方，右边或下边放不下就翻到左侧 / 上方，最后钳在屏幕内。
 * 单独成文件是为了能被 node --test 直接测试，不依赖 electron。
 */

export interface HintPoint {
  x: number
  y: number
}

export interface HintSize {
  width: number
  height: number
}

export interface HintArea {
  x: number
  y: number
  width: number
  height: number
}

/** 卡片相对光标的偏移。 */
export const HINT_OFFSET_X = 14
export const HINT_OFFSET_Y = 18
/** 窗口里给阴影留的透明内边距，和 hint.css 的 padding 保持一致。 */
export const HINT_PAD = 24
/** 窗口离屏幕边缘至少留这么多。 */
export const HINT_EDGE = 8

export function placeHintWindow(cursor: HintPoint, size: HintSize, area: HintArea): HintPoint {
  let left = cursor.x + HINT_OFFSET_X - HINT_PAD
  let top = cursor.y + HINT_OFFSET_Y - HINT_PAD

  if (left + size.width > area.x + area.width - HINT_EDGE) {
    left = cursor.x - HINT_OFFSET_X - size.width + HINT_PAD
  }
  if (top + size.height > area.y + area.height - HINT_EDGE) {
    top = cursor.y - HINT_OFFSET_Y - size.height + HINT_PAD
  }

  const minX = area.x + HINT_EDGE
  const minY = area.y + HINT_EDGE
  const maxX = Math.max(minX, area.x + area.width - size.width - HINT_EDGE)
  const maxY = Math.max(minY, area.y + area.height - size.height - HINT_EDGE)

  return {
    x: Math.round(Math.min(Math.max(left, minX), maxX)),
    y: Math.round(Math.min(Math.max(top, minY), maxY))
  }
}
