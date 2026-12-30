import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertDockerAction, assertDockerName, dockerArgs } from '../../src/main/docker-cmd.ts'

test('容器名只接受字母数字和 ._-', () => {
  assert.equal(assertDockerName('shop-web'), 'shop-web')
  assert.throws(() => assertDockerName('shop web'), /容器名无效/)
  assert.throws(() => assertDockerName('a;rm'), /容器名无效/)
})

test('动作必须在白名单里', () => {
  assert.equal(assertDockerAction('logs'), 'logs')
  assert.throws(() => assertDockerAction('rm'), /不支持的 Docker 动作/)
})

test('日志跟随带固定 tail，不接受自由参数', () => {
  assert.deepEqual(dockerArgs('logs', 'shop-web', true), [
    'logs',
    '-f',
    '--tail',
    '200',
    'shop-web'
  ])
})
