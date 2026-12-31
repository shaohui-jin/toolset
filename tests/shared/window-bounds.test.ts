import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clampWindowBounds } from '../../src/shared/window-bounds.ts'

const primary = { x: 0, y: 0, width: 1920, height: 1040 }
const left = { x: -1920, y: 0, width: 1920, height: 1040 }

test('窗口边界：工作区内保持不动', () => {
  const result = clampWindowBounds({ x: 120, y: 80, width: 220, height: 593 }, [primary])
  assert.deepEqual(result, { x: 120, y: 80, width: 220, height: 593 })
})

test('窗口边界：四个方向越界时贴住工作区边缘', () => {
  assert.deepEqual(clampWindowBounds({ x: -120, y: 80, width: 220, height: 300 }, [primary]), {
    x: 0,
    y: 80,
    width: 220,
    height: 300
  })
  assert.deepEqual(clampWindowBounds({ x: 1900, y: 80, width: 220, height: 300 }, [primary]), {
    x: 1700,
    y: 80,
    width: 220,
    height: 300
  })
  assert.deepEqual(clampWindowBounds({ x: 100, y: -50, width: 220, height: 300 }, [primary]), {
    x: 100,
    y: 0,
    width: 220,
    height: 300
  })
  assert.deepEqual(clampWindowBounds({ x: 100, y: 1000, width: 220, height: 300 }, [primary]), {
    x: 100,
    y: 740,
    width: 220,
    height: 300
  })
})

test('窗口边界：副屏负坐标区域可正常停留', () => {
  const result = clampWindowBounds({ x: -1500, y: 100, width: 220, height: 300 }, [primary, left])
  assert.deepEqual(result, { x: -1500, y: 100, width: 220, height: 300 })
})

test('窗口边界：允许跨过两个屏幕的交界处，不被推回原屏幕', () => {
  const right = { x: 1920, y: 0, width: 1920, height: 1040 }
  assert.deepEqual(
    clampWindowBounds({ x: 1800, y: 100, width: 220, height: 300 }, [primary, right]),
    { x: 1800, y: 100, width: 220, height: 300 }
  )
  assert.deepEqual(
    clampWindowBounds({ x: 2000, y: 100, width: 220, height: 300 }, [primary, right]),
    { x: 2000, y: 100, width: 220, height: 300 }
  )
})

test('窗口边界：跨屏后仍限制在整个桌面外沿之内', () => {
  const right = { x: 1920, y: 0, width: 1920, height: 1040 }
  assert.deepEqual(
    clampWindowBounds({ x: 3800, y: 100, width: 220, height: 300 }, [primary, right]),
    { x: 3620, y: 100, width: 220, height: 300 }
  )
  assert.deepEqual(
    clampWindowBounds({ x: -100, y: 100, width: 220, height: 300 }, [primary, right]),
    { x: 0, y: 100, width: 220, height: 300 }
  )
})

test('窗口边界：上下拼接的屏幕也能跨屏', () => {
  const bottom = { x: 0, y: 1080, width: 1920, height: 1080 }
  const result = clampWindowBounds({ x: 100, y: 980, width: 220, height: 300 }, [
    { x: 0, y: 0, width: 1920, height: 1080 },
    bottom
  ])
  assert.deepEqual(result, { x: 100, y: 980, width: 220, height: 300 })
})

test('窗口边界：完全在屏幕外时回到最近的工作区', () => {
  assert.deepEqual(
    clampWindowBounds({ x: 2400, y: 100, width: 220, height: 300 }, [primary, left]),
    { x: 1700, y: 100, width: 220, height: 300 }
  )
  assert.deepEqual(
    clampWindowBounds({ x: -2400, y: 100, width: 220, height: 300 }, [primary, left]),
    { x: -1920, y: 100, width: 220, height: 300 }
  )
})

test('窗口边界：窗口大于工作区时缩到工作区大小', () => {
  const result = clampWindowBounds({ x: 100, y: 100, width: 3000, height: 2000 }, [primary])
  assert.deepEqual(result, { x: 0, y: 0, width: 1920, height: 1040 })
})

test('窗口边界：小于最小尺寸时先放大再钳制', () => {
  const result = clampWindowBounds({ x: 1900, y: 1030, width: 100, height: 20 }, [primary], {
    minWidth: 220,
    minHeight: 44
  })
  assert.deepEqual(result, { x: 1700, y: 996, width: 220, height: 44 })
})

test('窗口边界：没有显示器信息时只校正尺寸并取整', () => {
  const result = clampWindowBounds({ x: 12.6, y: 8.4, width: 100.2, height: 20.7 }, [], {
    minWidth: 220,
    minHeight: 44
  })
  assert.deepEqual(result, { x: 13, y: 8, width: 220, height: 44 })
})
