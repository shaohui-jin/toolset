import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeLaunchEnv } from '../../src/shared/launch-env.ts'

test('启动环境：剥离全部 ELECTRON_ 前缀变量，保留其余', () => {
  const clean = sanitizeLaunchEnv({
    ELECTRON_RENDERER_URL: 'http://localhost:5173',
    ELECTRON_RUN_AS_NODE: '1',
    PATH: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\x'
  })
  assert.deepEqual(clean, {
    PATH: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\x'
  })
})

test('启动环境：空环境与无前缀环境原样通过', () => {
  assert.deepEqual(sanitizeLaunchEnv({}), {})
  assert.deepEqual(sanitizeLaunchEnv({ PATH: 'C:\\Windows' }), { PATH: 'C:\\Windows' })
})
