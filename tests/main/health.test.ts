import { test } from 'node:test'
import assert from 'node:assert/strict'
import type {
  CertItem,
  DiskVolumeInfo,
  IndexStatus,
  NvmSnapshot,
  ProxyState,
  ServiceItem,
  StartupItem,
  InstalledApp
} from '../../src/shared/contract.ts'
import { countLevels, evaluateHealth } from '../../src/main/health.ts'
import type { HealthFacts } from '../../src/main/health.ts'
import type { PathFacts } from '../../src/main/path-health.ts'

const GB = 1024 ** 3
const NOW = Date.parse('2026-12-29T00:00:00Z')

function makeNvm(overrides: Partial<NvmSnapshot> = {}): NvmSnapshot {
  return {
    exePath: 'D:\\nvm\\nvm.exe',
    root: 'D:\\nvm',
    symlink: 'D:\\nvm\\current',
    mirror: null,
    npmMirror: null,
    current: '24.9.0',
    installed: [
      { version: '24.9.0', current: true },
      { version: '22.11.0', current: false }
    ],
    ...overrides
  }
}

function makeProxy(actual: Partial<ProxyState['actual']> = {}): ProxyState {
  return {
    actual: {
      system: '',
      git: '',
      npm: '',
      registry: '',
      hosts: '',
      ...actual
    },
    profiles: [],
    appliedProfileId: null,
    hasBackup: false,
    env: [],
    sources: [],
    speeds: [],
    hosts: {
      file: 'C:\\Windows\\System32\\drivers\\etc\\hosts',
      readable: true,
      managed: [],
      others: [],
      managedAt: -1,
      hasBackup: false
    }
  }
}

function makeCert(name: string, daysLeft: number): CertItem {
  return {
    store: 'CurrentUser\\My',
    thumbprint: name.padEnd(40, '0'),
    subject: `CN=${name}`,
    issuer: 'CN=Test CA',
    friendlyName: '',
    notBefore: '2026-01-01T00:00:00.000Z',
    notAfter: '2027-01-01T00:00:00.000Z',
    hasPrivateKey: false,
    daysLeft,
    status: daysLeft < 0 ? 'expired' : daysLeft <= 30 ? 'soon' : 'ok'
  }
}

function makeVolume(letter: string, totalGb: number, freeGb: number): DiskVolumeInfo {
  return { letter, label: '', totalBytes: totalGb * GB, freeBytes: freeGb * GB }
}

function makeIndex(overrides: Partial<IndexStatus> = {}): IndexStatus {
  return {
    entries: 1200,
    builtAt: NOW,
    scanning: false,
    refreshing: false,
    watching: false,
    scannedCount: 0,
    currentRoot: '',
    error: null,
    ...overrides
  }
}

function makePath(overrides: Partial<PathFacts> = {}): PathFacts {
  return {
    entries: [
      { path: 'C:/Program Files/nodejs', exists: true, duplicate: false },
      { path: 'C:/Program Files/Git/cmd', exists: true, duplicate: false }
    ],
    commands: [
      { name: 'node', matches: ['C:/Program Files/nodejs/node.exe'] },
      { name: 'git', matches: ['C:/Program Files/Git/cmd/git.exe'] }
    ],
    error: null,
    ...overrides
  }
}

function baseFacts(): HealthFacts {
  return {
    nvm: makeNvm(),
    nvmError: null,
    gitVersion: 'git version 2.45.1.windows.1',
    gitError: null,
    path: makePath(),
    proxy: makeProxy(),
    proxyError: null,
    certs: [],
    certError: null,
    services: { items: [], error: null },
    startup: { items: [], error: null },
    apps: { items: [], error: null },
    volumes: [makeVolume('C:', 500, 200)],
    index: makeIndex()
  }
}

function byId(items: ReturnType<typeof evaluateHealth>, id: string) {
  return items.find((item) => item.id === id)!
}

test('全部正常时八项都通过', () => {
  const items = evaluateHealth(baseFacts())
  assert.equal(items.length, 8)
  assert.deepEqual(countLevels(items), { ok: 8, warn: 0, error: 0, unknown: 0 })
  assert.match(byId(items, 'node').summary, /当前 Node 24\.9\.0/)
  assert.match(byId(items, 'node').detail, /已安装 2 个版本/)
  assert.equal(byId(items, 'proxy').level, 'ok')
  assert.match(byId(items, 'disk').detail, /C: 剩余 200\.0 GB \/ 500\.0 GB（40%）/)
})

test('问题项排在最前：error → warn → unknown → ok', () => {
  const facts = baseFacts()
  facts.certs = [makeCert('old-cert', -3)]
  facts.nvm = makeNvm({ current: null })
  facts.index = makeIndex({ builtAt: null })
  const items = evaluateHealth(facts)
  assert.equal(items[0]!.id, 'cert')
  assert.equal(items[0]!.level, 'error')
  const levels = items.map((item) => item.level)
  const order = { error: 0, warn: 1, unknown: 2, ok: 3 }
  const sorted = [...levels].sort((a, b) => order[a] - order[b])
  assert.deepEqual(levels, sorted)
  assert.equal(byId(items, 'node').level, 'warn')
  assert.equal(byId(items, 'index').level, 'warn')
})

test('证书：30 天内到期是警告，过期是问题', () => {
  const soon = baseFacts()
  soon.certs = [makeCert('api-local', 5)]
  const soonItems = evaluateHealth(soon)
  assert.equal(byId(soonItems, 'cert').level, 'warn')
  assert.match(byId(soonItems, 'cert').summary, /1 张证书 30 天内到期/)
  assert.match(byId(soonItems, 'cert').detail, /api-local（5 天后到期）/)

  const expired = baseFacts()
  expired.certs = [makeCert('api-local', -2), makeCert('dev-cert', 10)]
  const expiredItems = evaluateHealth(expired)
  assert.equal(byId(expiredItems, 'cert').level, 'error')
  assert.match(byId(expiredItems, 'cert').summary, /1 张证书已过期，另有 1 张 30 天内到期/)
  assert.equal(byId(expiredItems, 'cert').toolId, 'cert')
  // 带上第一条待处理证书所在存储与「只看需关注」标记，跳到证书页直接定位
  assert.deepEqual(byId(expiredItems, 'cert').toolParams, {
    store: 'CurrentUser\\My',
    attention: '1'
  })
  assert.equal(byId(soonItems, 'cert').toolParams?.attention, '1')
})

test('Git 缺失给出可复制的安装命令', () => {
  const facts = baseFacts()
  facts.gitVersion = null
  facts.gitError = 'spawn git ENOENT'
  const item = byId(evaluateHealth(facts), 'git')
  assert.equal(item.level, 'warn')
  assert.ok(item.command?.includes('Git.Git'))
})

test('代理：三处都配好通过，只配一部分警告', () => {
  const partial = baseFacts()
  partial.proxy = makeProxy({ system: 'http://127.0.0.1:7890' })
  const item = byId(evaluateHealth(partial), 'proxy')
  assert.equal(item.level, 'warn')
  assert.match(item.summary, /只在部分位置生效/)
  assert.match(item.detail, /git 代理：未设置/)
  assert.equal(item.toolId, 'env')

  const full = baseFacts()
  full.proxy = makeProxy({
    system: 'http://127.0.0.1:7890',
    git: 'http://127.0.0.1:7890',
    npm: 'http://127.0.0.1:7890',
    registry: 'https://registry.npmmirror.com/'
  })
  const okItem = byId(evaluateHealth(full), 'proxy')
  assert.equal(okItem.level, 'ok')
})

test('残留：启动项与已装软件指向不存在的文件时警告', () => {
  const facts = baseFacts()
  const startup: StartupItem = {
    name: 'OldUpdater',
    command: '"C:\\Program Files\\Gone\\updater.exe"',
    source: '注册表',
    missing: true
  }
  const app: InstalledApp = {
    id: 'old-app',
    name: '旧软件',
    version: '1.0',
    publisher: 'x',
    installDate: '',
    location: 'C:\\Gone',
    missing: true,
    canUninstall: false
  }
  const service: ServiceItem = {
    name: 'gone-svc',
    display: 'Gone Service',
    state: 'Stopped',
    startMode: 'Auto',
    path: 'C:\\Gone\\svc.exe',
    pid: 0,
    missing: false
  }
  facts.startup = { items: [startup], error: null }
  facts.apps = { items: [app], error: null }
  facts.services = { items: [service], error: null }
  const item = byId(evaluateHealth(facts), 'residue')
  assert.equal(item.level, 'warn')
  assert.match(item.summary, /发现 2 处卸载残留/)
  assert.match(item.detail, /旧软件/)
  assert.match(item.detail, /OldUpdater/)
  assert.equal(item.toolId, 'local')
  // 启动项有残留时，跳过去直接停在「服务与自启 → 启动项」
  assert.deepEqual(item.toolParams, { tab: 'system', view: 'startup' })
})

test('磁盘：剩余不足 10% 或不足 5 GB 时警告', () => {
  const facts = baseFacts()
  facts.volumes = [makeVolume('C:', 500, 40), makeVolume('D:', 1000, 800)]
  const item = byId(evaluateHealth(facts), 'disk')
  assert.equal(item.level, 'warn')
  assert.match(item.summary, /C: 剩余空间不足（8%）/)
  assert.match(item.detail, /D: 剩余 800\.0 GB/)

  const smallFree = baseFacts()
  smallFree.volumes = [makeVolume('E:', 20, 4)]
  assert.equal(byId(evaluateHealth(smallFree), 'disk').level, 'warn')
})

test('读取失败降级为未知，不把整页判死', () => {
  const facts = baseFacts()
  facts.nvm = null
  facts.nvmError = '读取 nvm 超时'
  facts.proxy = null
  facts.proxyError = '读取代理配置超时'
  facts.certs = []
  facts.certError = '读取证书失败'
  facts.services = { items: [], error: '服务读取超时' }
  facts.startup = { items: [], error: '启动项读取超时' }
  facts.apps = { items: [], error: '软件读取超时' }
  const items = evaluateHealth(facts)
  assert.equal(byId(items, 'node').level, 'unknown')
  assert.match(byId(items, 'node').detail, /超时/)
  assert.equal(byId(items, 'proxy').level, 'unknown')
  assert.equal(byId(items, 'cert').level, 'unknown')
  assert.equal(byId(items, 'residue').level, 'unknown')
})

test('文件索引：没建过是警告，正在建是未知，建过是通过', () => {
  const missing = baseFacts()
  missing.index = makeIndex({ builtAt: null })
  assert.equal(byId(evaluateHealth(missing), 'index').level, 'warn')

  const scanning = baseFacts()
  scanning.index = makeIndex({ builtAt: null, scanning: true, scannedCount: 300 })
  const scanningItem = byId(evaluateHealth(scanning), 'index')
  assert.equal(scanningItem.level, 'unknown')
  assert.match(scanningItem.detail, /300/)

  const okItem = byId(evaluateHealth(baseFacts()), 'index')
  assert.equal(okItem.level, 'ok')
  assert.match(okItem.summary, /已索引 1200 个文件/)
})

test('PATH：失效目录、重复项与被遮蔽的命令给出警告', () => {
  const facts = baseFacts()
  facts.path = makePath({
    entries: [
      { path: 'C:/old/node', exists: false, duplicate: false },
      { path: 'C:/nodejs', exists: true, duplicate: false },
      { path: 'c:/NODEJS', exists: true, duplicate: true }
    ],
    commands: [
      {
        name: 'node',
        matches: ['C:/nodejs/node.exe', 'C:/Program Files/nodejs/node.exe']
      },
      { name: 'git', matches: ['C:/Program Files/Git/cmd/git.exe'] }
    ]
  })
  const item = byId(evaluateHealth(facts), 'path')
  assert.equal(item.level, 'warn')
  assert.match(item.summary, /PATH 需留意/)
  assert.match(item.summary, /1 个失效目录/)
  assert.match(item.summary, /1 个重复目录/)
  assert.match(item.summary, /node 被多个位置命中/)
  assert.ok(item.detail.includes('C:/old/node'))
  assert.match(item.detail, /实际用第一个/)
})

test('PATH：只有失效目录、读取失败或全部正常', () => {
  const missing = baseFacts()
  missing.path = makePath({
    entries: [{ path: 'C:/gone', exists: false, duplicate: false }],
    commands: [{ name: 'node', matches: ['C:/nodejs/node.exe'] }]
  })
  assert.equal(byId(evaluateHealth(missing), 'path').level, 'warn')
  assert.match(byId(evaluateHealth(missing), 'path').summary, /1 个失效目录/)

  const failed = baseFacts()
  failed.path = makePath({ entries: [], commands: [], error: 'PATH 读取超时' })
  const unknownItem = byId(evaluateHealth(failed), 'path')
  assert.equal(unknownItem.level, 'unknown')
  assert.match(unknownItem.detail, /超时/)

  const okItem = byId(evaluateHealth(baseFacts()), 'path')
  assert.equal(okItem.level, 'ok')
  assert.match(okItem.summary, /PATH 正常（2 个目录）/)
  assert.match(okItem.detail, /node →/)
})
