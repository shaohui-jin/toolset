import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HINT_EDGE, HINT_PAD, placeHintWindow } from '../../src/main/copy-hint-pos.ts'

const AREA = { x: 0, y: 0, width: 1920, height: 1040 }
const SIZE = { width: 360, height: 80 }

test('默认贴在光标右下方，扣掉窗口内边距', () => {
  const pos = placeHintWindow({ x: 400, y: 300 }, SIZE, AREA)
  assert.deepEqual(pos, { x: 400 + 14 - HINT_PAD, y: 300 + 18 - HINT_PAD })
})

test('右边放不下时翻到光标左侧', () => {
  const pos = placeHintWindow({ x: 1880, y: 300 }, SIZE, AREA)
  // 翻到左侧：x - 14 - width + pad
  assert.equal(pos.x, 1880 - 14 - SIZE.width + HINT_PAD)
  assert.equal(pos.y, 300 + 18 - HINT_PAD)
})

test('下边放不下时翻到光标上方', () => {
  const pos = placeHintWindow({ x: 400, y: 1020 }, SIZE, AREA)
  assert.equal(pos.x, 400 + 14 - HINT_PAD)
  assert.equal(pos.y, 1020 - 18 - SIZE.height + HINT_PAD)
})

test('右下角同时触发翻转', () => {
  const pos = placeHintWindow({ x: 1890, y: 1020 }, SIZE, AREA)
  assert.equal(pos.x, 1890 - 14 - SIZE.width + HINT_PAD)
  assert.equal(pos.y, 1020 - 18 - SIZE.height + HINT_PAD)
})

test('光标顶到屏幕最右下角时钳在屏幕内', () => {
  const pos = placeHintWindow({ x: 1920, y: 1040 }, SIZE, AREA)
  assert.equal(pos.x, AREA.width - SIZE.width - HINT_EDGE)
  assert.equal(pos.y, AREA.height - SIZE.height - HINT_EDGE)
})

test('副屏坐标为负（左侧 / 上方显示器）时按工作区钳制', () => {
  const leftMonitor = { x: -1920, y: 0, width: 1920, height: 1040 }
  const pos = placeHintWindow({ x: -1910, y: 200 }, SIZE, leftMonitor)
  assert.equal(pos.x, leftMonitor.x + HINT_EDGE)
  // 不能因为坐标是负数就被当成溢出翻到更左边
  assert.ok(pos.x >= -1920 + HINT_EDGE)

  // 上方副屏（y 为负）靠近底部时也是向上翻转，且仍钳在工作区内
  const topMonitor = { x: 0, y: -1080, width: 1920, height: 1040 }
  const pos2 = placeHintWindow({ x: 500, y: -60 }, SIZE, topMonitor)
  assert.equal(pos2.y, -60 - 18 - SIZE.height + HINT_PAD)
  assert.ok(pos2.y >= topMonitor.y + HINT_EDGE)

  // 同一块上方副屏，光标靠近顶部时正常向下展开
  const pos3 = placeHintWindow({ x: 500, y: -1050 }, SIZE, topMonitor)
  assert.equal(pos3.y, -1050 + 18 - HINT_PAD)
})

test('工作区比窗口还小时钳在左上角，不出负坐标', () => {
  const tiny = { x: 0, y: 0, width: 200, height: 60 }
  const pos = placeHintWindow({ x: 100, y: 30 }, SIZE, tiny)
  assert.deepEqual(pos, { x: HINT_EDGE, y: HINT_EDGE })
})
