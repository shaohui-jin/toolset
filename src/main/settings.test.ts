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

const ALL_KINDS = { json: true, jwt: true, url: true, target: true }

const DEFAULTS: Settings = {
  theme: 'light',
  copyHint: true,
  copyHintStyle: 'card',
  copyHintKinds: ALL_KINDS,
  disabledTools: []
}

test('默认亮色主题、所有开关与支持内容都是开的：复制提示开、卡片样式、四项全选', () => {
  assert.deepEqual(DEFAULT_SETTINGS, DEFAULTS)
  assert.deepEqual(sanitizeSettings(null), DEFAULTS)
  assert.deepEqual(sanitizeSettings(undefined), DEFAULTS)
  assert.deepEqual(sanitizeSettings('oops'), DEFAULTS)
  // 旧版本配置文件里没有 copyHintKinds / disabledTools / theme：按「全开、亮色」处理
  assert.deepEqual(sanitizeSettings({ copyHint: true, copyHintStyle: 'card' }), DEFAULTS)
})

test('非法字段与非法样式回落到默认值', () => {
  assert.deepEqual(
    sanitizeSettings({
      theme: 'neon',
      copyHint: 'yes',
      copyHintStyle: 'fancy',
      copyHintKinds: 'all',
      disabledTools: 'all'
    }),
    DEFAULTS
  )
  assert.deepEqual(sanitizeSettings({ copyHint: false, copyHintStyle: 'pill' }), {
    theme: 'light',
    copyHint: false,
    copyHintStyle: 'pill',
    copyHintKinds: ALL_KINDS,
    disabledTools: []
  })
  assert.deepEqual(sanitizeSettings({ theme: 'dark', copyHint: false, extra: 1 }), {
    theme: 'dark',
    copyHint: false,
    copyHintStyle: 'card',
    copyHintKinds: ALL_KINDS,
    disabledTools: []
  })
})

test('copyHintKinds：缺项与非法值按开启处理，显式 false 保留', () => {
  assert.deepEqual(
    sanitizeSettings({ copyHintKinds: { json: false, jwt: 'no', url: null, extra: false } })
      .copyHintKinds,
    { json: false, jwt: true, url: true, target: true }
  )
  assert.deepEqual(sanitizeSettings({ copyHintKinds: [] }).copyHintKinds, ALL_KINDS)
  assert.deepEqual(sanitizeSettings({ copyHintKinds: { target: false } }).copyHintKinds, {
    json: true,
    jwt: true,
    url: true,
    target: false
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
  const expectedPill = { ...DEFAULTS, copyHintStyle: 'pill' as const }
  assert.deepEqual(next, expectedPill)
  assert.deepEqual(saved.at(-1), expectedPill)
  assert.deepEqual(get(), expectedPill)

  // 非法的 patch 不改变当前值
  assert.deepEqual(
    await update({
      theme: 'sepia',
      copyHintStyle: 'bad',
      copyHint: 'no',
      copyHintKinds: 'bad',
      disabledTools: 'bad'
    }),
    expectedPill
  )

  // 支持的内容：只改传进来的那一项，其余保持开启；返回对象不与内部共用引用
  const kinds = await update({ copyHintKinds: { json: false, bogus: false } })
  assert.deepEqual(kinds.copyHintKinds, { json: false, jwt: true, url: true, target: true })
  assert.deepEqual(saved.at(-1)?.copyHintKinds, { json: false, jwt: true, url: true, target: true })
  kinds.copyHintKinds.json = true
  assert.equal(get().copyHintKinds.json, false)

  // 再取消一项，已有的 false 保持不变
  assert.deepEqual((await update({ copyHintKinds: { url: false } })).copyHintKinds, {
    json: false,
    jwt: true,
    url: false,
    target: true
  })

  // 重新勾选
  assert.deepEqual((await update({ copyHintKinds: { json: true, url: true } })).copyHintKinds, {
    json: true,
    jwt: true,
    url: true,
    target: true
  })

  // 切到暗色并落盘
  assert.deepEqual((await update({ theme: 'dark' })).theme, 'dark')
  assert.equal(saved.at(-1)?.theme, 'dark')

  // 关掉几个功能：去重后保存，返回的数组不与内部状态共用引用
  const disabled = await update({ disabledTools: ['docker', 'docker', ' image '] })
  assert.deepEqual(disabled.disabledTools, ['docker', 'image'])
  assert.deepEqual(saved.at(-1)?.disabledTools, ['docker', 'image'])
  disabled.disabledTools.push('cert')
  assert.deepEqual(get().disabledTools, ['docker', 'image'])

  // 全部开启：清空列表
  assert.deepEqual((await update({ disabledTools: [] })).disabledTools, [])

  // 切回亮色与关闭提示
  assert.deepEqual(await update({ theme: 'light', copyHint: false }), {
    ...DEFAULTS,
    copyHint: false,
    copyHintStyle: 'pill'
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
  assert.deepEqual(await update({ theme: 'dark', copyHint: false, disabledTools: ['docker'] }), {
    ...DEFAULTS,
    theme: 'dark',
    copyHint: false,
    disabledTools: ['docker']
  })
})
