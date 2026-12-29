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

const DEFAULTS: Settings = { copyHint: true, copyHintStyle: 'card', disabledTools: [] }

test('默认所有开关都是开的：复制提示开、卡片样式、没有关掉的功能', () => {
  assert.deepEqual(DEFAULT_SETTINGS, DEFAULTS)
  assert.deepEqual(sanitizeSettings(null), DEFAULTS)
  assert.deepEqual(sanitizeSettings(undefined), DEFAULTS)
  assert.deepEqual(sanitizeSettings('oops'), DEFAULTS)
  // 旧版本配置文件里没有 disabledTools：按「全部开启」处理
  assert.deepEqual(sanitizeSettings({ copyHint: true, copyHintStyle: 'card' }), DEFAULTS)
})

test('非法字段与非法样式回落到默认值', () => {
  assert.deepEqual(
    sanitizeSettings({ copyHint: 'yes', copyHintStyle: 'fancy', disabledTools: 'all' }),
    DEFAULTS
  )
  assert.deepEqual(sanitizeSettings({ copyHint: false, copyHintStyle: 'pill' }), {
    copyHint: false,
    copyHintStyle: 'pill',
    disabledTools: []
  })
  assert.deepEqual(sanitizeSettings({ copyHint: false, extra: 1 }), {
    copyHint: false,
    copyHintStyle: 'card',
    disabledTools: []
  })
})

test('disabledTools 去重、去空、过滤非法项并限制条数', () => {
  assert.deepEqual(
    sanitizeSettings({
      disabledTools: ['docker', ' docker ', '', '  ', 1, null, 'docker', 'image']
    }).disabledTools,
    ['docker', 'image']
  )
  assert.deepEqual(sanitizeSettings({ disabledTools: ['x'.repeat(65), 'ok'] }).disabledTools, [
    'ok'
  ])
  const many = Array.from({ length: 260 }, (_, index) => `tool-${index}`)
  assert.equal(sanitizeSettings({ disabledTools: many }).disabledTools.length, 200)
})

test('update 只合并认识的字段并落盘；读回损坏文件用默认值', async () => {
  const saved: Settings[] = []
  useSettingsStore({
    read: async () => ({ copyHint: true, copyHintStyle: 'card' }),
    write: async (value) => {
      saved.push(value)
    }
  })
  assert.deepEqual(await load(), DEFAULTS)

  const next = await update({ copyHintStyle: 'pill', unknown: 'x' })
  assert.deepEqual(next, { copyHint: true, copyHintStyle: 'pill', disabledTools: [] })
  assert.deepEqual(saved.at(-1), { copyHint: true, copyHintStyle: 'pill', disabledTools: [] })
  assert.deepEqual(get(), { copyHint: true, copyHintStyle: 'pill', disabledTools: [] })

  // 非法的 patch 不改变当前值
  assert.deepEqual(await update({ copyHintStyle: 'bad', copyHint: 'no', disabledTools: 'bad' }), {
    copyHint: true,
    copyHintStyle: 'pill',
    disabledTools: []
  })

  // 关掉几个功能：去重后保存，返回的数组不与内部状态共用引用
  const disabled = await update({ disabledTools: ['docker', 'docker', ' image '] })
  assert.deepEqual(disabled.disabledTools, ['docker', 'image'])
  assert.deepEqual(saved.at(-1)?.disabledTools, ['docker', 'image'])
  disabled.disabledTools.push('cert')
  assert.deepEqual(get().disabledTools, ['docker', 'image'])

  // 全部开启：清空列表
  assert.deepEqual((await update({ disabledTools: [] })).disabledTools, [])

  // 关闭提示
  assert.deepEqual(await update({ copyHint: false }), {
    copyHint: false,
    copyHintStyle: 'pill',
    disabledTools: []
  })

  // 读盘抛错 / 写盘抛错都不影响内存状态
  useSettingsStore({
    read: async () => {
      throw new Error('disk gone')
    },
    write: async () => {
      throw new Error('readonly')
    }
  })
  assert.deepEqual(await load(), DEFAULTS)
  assert.deepEqual(await update({ copyHint: false, disabledTools: ['docker'] }), {
    copyHint: false,
    copyHintStyle: 'card',
    disabledTools: ['docker']
  })
})
