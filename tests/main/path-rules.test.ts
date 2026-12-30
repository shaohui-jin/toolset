/**
 * 目录跳过规则的测试。
 *
 * 这组规则的代价是「跳错了就永远看不到」：用户不会知道
 * 某个目录被跳过了，只会觉得「搜索少了一堆结果」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  shouldSkipDir,
  shouldSkipHidden,
  SKIP_DEPENDENCIES,
  SKIP_SYSTEM
} from '../../src/main/path-rules.ts'

test('依赖目录两种模式都跳过', () => {
  assert.equal(shouldSkipDir('node_modules', 'project'), true)
  assert.equal(shouldSkipDir('node_modules', 'index'), true)
  assert.equal(shouldSkipDir('.git', 'project'), true)
  assert.equal(shouldSkipDir('dist', 'index'), true)
})

test('系统目录只有建索引时跳过', () => {
  assert.equal(shouldSkipDir('windows', 'index'), true)
  assert.equal(shouldSkipDir('windows', 'project'), false)
  assert.equal(shouldSkipDir('winsxs', 'index'), true)
  assert.equal(shouldSkipDir('winsxs', 'project'), false)
})

test('普通目录名不跳过', () => {
  assert.equal(shouldSkipDir('src', 'project'), false)
  assert.equal(shouldSkipDir('packages', 'index'), false)
  assert.equal(shouldSkipDir('my-project', 'project'), false)
})

test('大小写不敏感', () => {
  assert.equal(shouldSkipDir('NODE_MODULES', 'project'), true)
  assert.equal(shouldSkipDir('Node_Modules', 'index'), true)
  assert.equal(shouldSkipDir('WINDOWS', 'index'), true)
})

test('隐藏目录只在建索引时跳过', () => {
  // 有些团队把项目放在 .projects 这类目录下，扫项目时不能跳
  assert.equal(shouldSkipHidden('project'), false)
  assert.equal(shouldSkipHidden('index'), true)
})

test('两份名单没有重叠，避免同一个名字要改两处', () => {
  for (const name of SKIP_DEPENDENCIES) {
    assert.equal(SKIP_SYSTEM.has(name), false, `${name} 同时出现在两份名单里`)
  }
})
