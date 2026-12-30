import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ProcessTreeNode } from '../../src/shared/contract.ts'
import { collectRunningPorts } from '../../src/main/project-ports.ts'

function node(
  overrides: Partial<ProcessTreeNode> & { pid: number; name: string }
): ProcessTreeNode {
  return {
    parentPid: null,
    exePath: '',
    commandLine: '',
    ports: [],
    ownerProject: null,
    listening: false,
    children: [],
    ...overrides
  }
}

test('项目服务端口：按根 PID 的子树收集监听端口与进程数', () => {
  const tree: ProcessTreeNode[] = [
    node({
      pid: 100,
      name: 'cmd.exe',
      children: [
        node({
          pid: 200,
          name: 'node.exe',
          parentPid: 100,
          listening: true,
          ports: [5173, 9229],
          children: [node({ pid: 300, name: 'esbuild.exe', parentPid: 200 })]
        })
      ]
    }),
    node({
      pid: 400,
      name: 'node.exe',
      listening: true,
      ports: [3000],
      ownerProject: 'D:/work/shop-web'
    })
  ]

  const result = collectRunningPorts(
    [
      { path: 'D:/work/shop-web', script: 'dev', rootPid: 100 },
      { path: 'D:/work/order-service', script: 'bootRun', rootPid: 500 }
    ],
    tree
  )

  assert.equal(result.length, 2)
  assert.deepEqual(
    result[0]!.ports.map((item) => item.port),
    [5173, 9229]
  )
  assert.equal(result[0]!.processCount, 3)
  assert.equal(result[0]!.ports[0]!.process, 'node.exe')

  // 根 PID 不在树里时按 ownerProject 兜底；没有监听者就返回空列表
  assert.deepEqual(result[1]!.ports, [])
})

test('项目服务端口：根 PID 找不到时按命令行归属兜底', () => {
  const tree: ProcessTreeNode[] = [
    node({
      pid: 700,
      name: 'java.exe',
      listening: true,
      ports: [8080],
      ownerProject: 'D:\\work\\order-service'
    }),
    node({
      pid: 800,
      name: 'node.exe',
      listening: true,
      ports: [3000],
      ownerProject: 'D:\\work\\shop-web-legacy'
    })
  ]
  const result = collectRunningPorts(
    [{ path: 'D:/work/order-service', script: 'bootRun', rootPid: 999 }],
    tree
  )
  assert.deepEqual(
    result[0]!.ports.map((item) => item.port),
    [8080]
  )
  assert.equal(result[0]!.processCount, 1)
})
