import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseLauncherQuery,
  rankByQuery,
  scoreFields,
  sortLauncherGroups
} from '../../src/shared/launcher-search.ts'

test('前缀解析：> 工具 / p 项目 / f 文件 / c 剪贴板 / # 端口', () => {
  assert.deepEqual(parseLauncherQuery('> 端口'), {
    mode: 'tools',
    label: '工具',
    q: '端口',
    raw: '> 端口'
  })
  assert.deepEqual(parseLauncherQuery('P shop'), {
    mode: 'projects',
    label: '项目',
    q: 'shop',
    raw: 'P shop'
  })
  assert.deepEqual(parseLauncherQuery('f config'), {
    mode: 'files',
    label: '文件',
    q: 'config',
    raw: 'f config'
  })
  assert.deepEqual(parseLauncherQuery('c json'), {
    mode: 'clips',
    label: '剪贴板',
    q: 'json',
    raw: 'c json'
  })
  assert.deepEqual(parseLauncherQuery('# 8080'), {
    mode: 'ports',
    label: '端口',
    q: '8080',
    raw: '# 8080'
  })
  assert.deepEqual(parseLauncherQuery('#8080'), {
    mode: 'ports',
    label: '端口',
    q: '8080',
    raw: '#8080'
  })
  // 不在前缀列表里的写法落到全部范围
  assert.equal(parseLauncherQuery('package.json').mode, 'all')
  assert.equal(parseLauncherQuery('json').mode, 'all')
  assert.equal(parseLauncherQuery('  verify  ').q, 'verify')
})

test('# 加十六进制颜色不抢：按颜色识别', () => {
  const color = parseLauncherQuery('#22d3ee')
  assert.equal(color.mode, 'all')
  assert.equal(color.q, '#22d3ee')
  const shorthand = parseLauncherQuery('#abc')
  assert.equal(shorthand.mode, 'all')
})

test('打分：名称命中高于说明命中，完全相等最高', () => {
  assert.equal(scoreFields('', ['json']), 1)
  assert.equal(scoreFields('json', ['JSON 格式化', '校验并展开']), 80)
  assert.equal(scoreFields('json', ['文本实验台', 'JSON、编解码']), 60)
  const nameHit = scoreFields('json', ['JSON 格式化', '校验并展开'])
  const hintHit = scoreFields('json', ['文本实验台', 'JSON、编解码'])
  assert.ok(nameHit > hintHit)
  assert.equal(scoreFields('port', ['项目', '导出']), 0)
})

test('rankByQuery：过滤不命中项，按分数排序，同分保持原顺序', () => {
  const items = [
    { name: '文本实验台', hint: 'JSON、编解码、时间戳' },
    { name: 'JSON 格式化', hint: '校验并展开' },
    { name: 'JSON 压缩', hint: '去掉空白' },
    { name: '端口与服务', hint: '端口、服务' }
  ]
  const ranked = rankByQuery(items, 'json', (item) => [item.name, item.hint])
  assert.deepEqual(
    ranked.map((entry) => entry.item.name),
    ['JSON 格式化', 'JSON 压缩', '文本实验台']
  )
  assert.ok(ranked[0]!.score > ranked[2]!.score)
  // 空查询保留全部与顺序
  assert.deepEqual(
    rankByQuery(items, '', (item) => [item.name]).map((entry) => entry.item.name),
    items.map((item) => item.name)
  )
})

test('分组按最佳命中排序，无搜索词时保持业务顺序', () => {
  const groups = [
    { title: '工具与设置', topScore: 60 },
    { title: '文本工具', topScore: 80 },
    { title: '文件', topScore: 45 }
  ]
  assert.deepEqual(
    sortLauncherGroups(groups, true).map((group) => group.title),
    ['文本工具', '工具与设置', '文件']
  )
  assert.deepEqual(
    sortLauncherGroups(groups, false).map((group) => group.title),
    ['工具与设置', '文本工具', '文件']
  )
})
