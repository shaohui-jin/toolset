/**
 * 代理方案 → 改动清单的测试。
 *
 * 重点是三处的格式差异：系统代理不带协议头，git/npm 要完整 URL。
 * 写错格式的后果是「显示已应用，但浏览器不走代理」，很难查。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ProxyActual, ProxyProfile } from '../shared/contract.ts'
import {
  assertProxyUrl,
  hasChanges,
  parseSystemProxy,
  planProxy,
  systemProxyValue
} from './proxy-plan.ts'

const empty: ProxyActual = { system: '', git: '', npm: '', registry: '' }

function profile(overrides: Partial<ProxyProfile> = {}): ProxyProfile {
  return {
    id: 'p1',
    name: '测试',
    http: 'http://127.0.0.1:7890',
    https: 'http://127.0.0.1:7890',
    noProxy: 'localhost,127.0.0.1',
    registry: '',
    targets: { system: true, git: true, npm: true },
    ...overrides
  }
}

test('接受 http / https，拒绝其他协议', () => {
  assert.equal(assertProxyUrl('http://127.0.0.1:7890', 'x'), 'http://127.0.0.1:7890')
  assert.equal(assertProxyUrl('https://proxy.local:8080', 'x'), 'https://proxy.local:8080')
  assert.throws(() => assertProxyUrl('socks5://127.0.0.1:1080', 'x'))
  assert.throws(() => assertProxyUrl('javascript:alert(1)', 'x'))
})

test('末尾斜杠被去掉，避免「明明一样却显示有改动」', () => {
  assert.equal(assertProxyUrl('http://127.0.0.1:7890/', 'x'), 'http://127.0.0.1:7890')
})

test('空串合法，表示直连', () => {
  assert.equal(assertProxyUrl('', 'x'), '')
  assert.equal(assertProxyUrl('   ', 'x'), '')
})

test('系统代理值：http 与 https 相同时写单个 host:port', () => {
  assert.equal(systemProxyValue('http://127.0.0.1:7890', 'http://127.0.0.1:7890'), '127.0.0.1:7890')
})

test('系统代理值：不同时按协议分开写', () => {
  assert.equal(
    systemProxyValue('http://127.0.0.1:7890', 'https://127.0.0.1:7891'),
    'http=127.0.0.1:7890;https=127.0.0.1:7891'
  )
})

test('系统代理值：只填一个时用它', () => {
  assert.equal(systemProxyValue('http://127.0.0.1:7890', ''), '127.0.0.1:7890')
  assert.equal(systemProxyValue('', 'http://127.0.0.1:7891'), '127.0.0.1:7891')
  assert.equal(systemProxyValue('', ''), '')
})

test('解析注册表值还原成完整 URL', () => {
  assert.equal(parseSystemProxy('127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(parseSystemProxy('http=1.2.3.4:1;https=1.2.3.4:2'), 'http://1.2.3.4:2')
  assert.equal(parseSystemProxy(''), '')
})

test('三处都勾时给出三条改动', () => {
  const plan = planProxy({ profile: profile(), actual: empty })
  assert.deepEqual(plan.blockers, [])
  assert.deepEqual(
    plan.changes.map((item) => item.target),
    ['system', 'git', 'npm']
  )
})

test('只勾一处时只动那一处', () => {
  const plan = planProxy({
    profile: profile({ targets: { system: false, git: false, npm: true } }),
    actual: empty
  })
  assert.deepEqual(
    plan.changes.map((item) => item.target),
    ['npm']
  )
})

test('一处都不勾时阻塞，不允许执行', () => {
  const plan = planProxy({
    profile: profile({ targets: { system: false, git: false, npm: false } }),
    actual: empty
  })
  assert.equal(plan.changes.length, 0)
  assert.equal(plan.blockers.length, 1)
})

test('地址非法时阻塞，且不产出任何改动', () => {
  const plan = planProxy({ profile: profile({ http: 'socks5://x:1' }), actual: empty })
  assert.equal(plan.blockers.length, 1)
  assert.equal(plan.changes.length, 0)
})

test('git 与 npm 用完整 URL，系统代理也用完整 URL 显示', () => {
  const plan = planProxy({ profile: profile(), actual: empty })
  const system = plan.changes.find((item) => item.target === 'system')!
  const git = plan.changes.find((item) => item.target === 'git')!
  const npm = plan.changes.find((item) => item.target === 'npm')!

  // 三处显示的都是完整 URL，可比；写入时 system 才转成 host:port
  assert.equal(system.to, 'http://127.0.0.1:7890')
  assert.equal(git.to, 'http://127.0.0.1:7890')
  assert.equal(npm.to, 'http://127.0.0.1:7890')
})

test('https 没填时 git/npm 退回 http 的值', () => {
  const plan = planProxy({ profile: profile({ https: '' }), actual: empty })
  assert.equal(plan.changes.find((item) => item.target === 'git')!.to, 'http://127.0.0.1:7890')
})

test('直连方案（地址全空）会把三处都清掉', () => {
  const plan = planProxy({
    profile: profile({ http: '', https: '' }),
    actual: {
      system: 'http://1.1.1.1:1',
      git: 'http://1.1.1.1:1',
      npm: 'http://1.1.1.1:1',
      registry: ''
    }
  })
  assert.deepEqual(
    plan.changes.map((item) => item.to),
    ['', '', '']
  )
})

test('不走代理的地址里带分号时阻塞', () => {
  const plan = planProxy({ profile: profile({ noProxy: 'a;b' }), actual: empty })
  assert.equal(plan.blockers.length, 1)
})

test('hasChanges 只在真有差异时为 true', () => {
  const same = planProxy({
    profile: profile(),
    actual: {
      system: 'http://127.0.0.1:7890',
      git: 'http://127.0.0.1:7890',
      npm: 'http://127.0.0.1:7890',
      registry: ''
    }
  })
  assert.equal(hasChanges(same), false)

  const diff = planProxy({ profile: profile(), actual: empty })
  assert.equal(hasChanges(diff), true)
})

test('系统代理改了但 git 保留原值时给出提醒', () => {
  const plan = planProxy({
    profile: profile({ targets: { system: true, git: false, npm: false } }),
    actual: { system: '', git: 'http://old:1', npm: '', registry: '' }
  })
  assert.equal(plan.warnings.length, 1)
  assert.match(plan.warnings[0]!, /git/)
})

test('npm 源是第四项，和代理并列出现', () => {
  const plan = planProxy({
    profile: profile({ registry: 'https://registry.npmmirror.com' }),
    actual: { system: '', git: '', npm: '', registry: 'https://registry.npmjs.org' }
  })

  const targets = plan.changes.map((item) => item.target)
  assert.deepEqual(targets, ['system', 'git', 'npm', 'registry'])

  const registry = plan.changes.find((item) => item.target === 'registry')
  assert.equal(registry?.from, 'https://registry.npmjs.org')
  assert.equal(registry?.to, 'https://registry.npmmirror.com')
  assert.equal(registry?.where, '~/.npmrc')
})

test('没勾 npm 时源也不写，整份 npmrc 都不动', () => {
  const plan = planProxy({
    profile: profile({
      registry: 'https://registry.npmmirror.com',
      targets: { system: true, git: false, npm: false }
    }),
    actual: empty
  })
  assert.equal(
    plan.changes.some((item) => item.target === 'registry'),
    false
  )
})

test('registry 为空表示这一项不参与，不产生改动', () => {
  const plan = planProxy({
    profile: profile({ registry: '' }),
    actual: empty
  })
  assert.equal(
    plan.changes.some((item) => item.target === 'registry'),
    false
  )
})

test('registry 末尾斜杠被去掉，避免每次都显示有改动', () => {
  const plan = planProxy({
    profile: profile({ registry: 'https://registry.npmmirror.com/' }),
    actual: { system: '', git: '', npm: '', registry: 'https://registry.npmmirror.com' }
  })
  const registry = plan.changes.find((item) => item.target === 'registry')
  assert.equal(registry?.from, registry?.to)
})
