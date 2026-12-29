import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SETTINGS,
  get,
  load,
  sanitizeSettings,
  update,
  useSettingsStore
} from './settings.ts'
import type { Settings } from '../shared/contract.ts'

test('默认偏好：开启复制提示，卡片样式', () => {
  assert.deepEqual(DEFAULT_SETTINGS, { copyHint: true, copyHintStyle: 'card' })
  assert.deepEqual(sanitizeSettings(null), DEFAULT_SETTINGS)
  assert.deepEqual(sanitizeSettings(undefined), DEFAULT_SETTINGS)
  assert.deepEqual(sanitizeSettings('oops'), DEFAULT_SETTINGS)
})

test('非法字段与非法样式回落到默认值', () => {
  assert.deepEqual(sanitizeSettings({ copyHint: 'yes', copyHintStyle: 'fancy' }), DEFAULT_SETTINGS)
  assert.deepEqual(sanitizeSettings({ copyHint: false, copyHintStyle: 'pill' }), {
    copyHint: false,
    copyHintStyle: 'pill'
  })
  assert.deepEqual(sanitizeSettings({ copyHint: false, extra: 1 }), {
    copyHint: false,
    copyHintStyle: 'card'
  })
})

test('update 只合并认识的字段并落盘；读回损坏文件用默认值', async () => {
  const saved: Settings[] = []
  useSettingsStore({
    read: async () => ({ copyHint: true, copyHintStyle: 'card' }),
    write: async (value) => {
      saved.push(value)
    }
  })
  assert.deepEqual(await load(), { copyHint: true, copyHintStyle: 'card' })

  const next = await update({ copyHintStyle: 'pill', unknown: 'x' })
  assert.deepEqual(next, { copyHint: true, copyHintStyle: 'pill' })
  assert.deepEqual(saved.at(-1), { copyHint: true, copyHintStyle: 'pill' })
  assert.deepEqual(get(), { copyHint: true, copyHintStyle: 'pill' })

  // 非法的 patch 不改变当前值
  assert.deepEqual(await update({ copyHintStyle: 'bad', copyHint: 'no' }), {
    copyHint: true,
    copyHintStyle: 'pill'
  })

  // 关闭提示
  assert.deepEqual(await update({ copyHint: false }), { copyHint: false, copyHintStyle: 'pill' })

  // 读盘抛错 / 写盘抛错都不影响内存状态
  useSettingsStore({
    read: async () => {
      throw new Error('disk gone')
    },
    write: async () => {
      throw new Error('readonly')
    }
  })
  assert.deepEqual(await load(), DEFAULT_SETTINGS)
  assert.deepEqual(await update({ copyHint: false }), {
    copyHint: false,
    copyHintStyle: 'card'
  })
})
