/**
 * 进程树的边界测试。
 *
 * 这些用例对应真实的坑，不是凑覆盖率：
 * - 父进程先退出时留下孤儿，不能因为找不到父亲就丢掉
 * - PID 复用能拼出 a→b→a 的环，不加防护会无限递归
 * - 整机有几百个进程，只该显示监听端口的那些和它们的祖先
 * - 命令行里的 token 不能原样显示
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { PortProcess } from '../../src/shared/contract.ts'
import {
  buildProcessTree,
  countDescendants,
  flattenTree,
  ownerOf,
  pathsInCommandLine,
  redactCommandLine,
  subtreePids,
  type FlatProcess
} from '../../src/main/process-tree.ts'

/** 造一条监听记录。只填测试关心的字段。 */
function port(pid: number, ports: number[], commandLine = ''): PortProcess {
  return {
    pid,
    name: `p${pid}`,
    exePath: '',
    addresses: ['127.0.0.1'],
    ports,
    sameNameCount: 1,
    parentPid: null,
    commandLine,
    ownerProject: null
  }
}

function flat(pid: number, parentPid: number | null, commandLine = ''): FlatProcess {
  return { pid, parentPid, name: `p${pid}`, exePath: '', commandLine }
}

test('按父子关系建出链路', () => {
  const tree = buildProcessTree([port(3, [3000])], [flat(1, 0), flat(2, 1), flat(3, 2)], [])

  assert.equal(tree.length, 1)
  assert.equal(tree[0]!.pid, 1)
  assert.equal(tree[0]!.children[0]!.pid, 2)
  assert.equal(tree[0]!.children[0]!.children[0]!.pid, 3)
  // 只有末端在监听，中间的 1、2 是为了链路才留下来的
  assert.equal(tree[0]!.listening, false)
  assert.equal(tree[0]!.children[0]!.children[0]!.listening, true)
})

test('父进程已退出时，孤儿提到顶层而不是丢掉', () => {
  // 进程 9 的父亲 99 已经不在进程表里了
  const tree = buildProcessTree([port(9, [5173])], [flat(9, 99)], [])

  assert.equal(tree.length, 1)
  assert.equal(tree[0]!.pid, 9)
  assert.equal(tree[0]!.ports[0], 5173)
})

test('PID 复用的环不会无限递归，节点也不会消失', () => {
  // 1 的父亲是 2，2 的父亲是 1
  const tree = buildProcessTree([port(2, [8080])], [flat(1, 2), flat(2, 1)], [])

  const seen = flattenTree(tree).map((item) => item.node.pid)
  assert.deepEqual(seen.sort(), [1, 2])
  // 环里必须有一个被断边提到顶层，否则两个都到不了根
  assert.equal(tree.length, 1)
})

test('只保留监听进程及其祖先，其余剪掉', () => {
  const tree = buildProcessTree(
    [port(5, [3000])],
    // 4 和 6 与链路无关，不该出现
    [flat(1, 0), flat(2, 1), flat(3, 2), flat(4, 0), flat(5, 3), flat(6, 4)],
    []
  )

  const seen = flattenTree(tree).map((item) => item.node.pid)
  assert.deepEqual(seen, [1, 2, 3, 5])
  assert.equal(seen.includes(4), false)
  assert.equal(seen.includes(6), false)
})

test('多个监听进程按端口升序排', () => {
  const tree = buildProcessTree(
    [port(10, [8080]), port(11, [3000]), port(12, [5173])],
    [flat(10, 0), flat(11, 0), flat(12, 0)],
    []
  )

  assert.deepEqual(
    tree.map((item) => item.pid),
    [11, 12, 10]
  )
})

test('父进程 PID 等于自己的节点当根处理', () => {
  const tree = buildProcessTree([port(7, [4000])], [flat(7, 7)], [])
  assert.equal(tree.length, 1)
  assert.equal(tree[0]!.pid, 7)
})

test('命令行里的敏感参数被打码', () => {
  assert.equal(redactCommandLine('node app.js --token=abc123'), 'node app.js --token=***')
  // 空格写法保留空格，不硬改成等号：原文长什么样，打码后还长什么样
  assert.equal(redactCommandLine('node app.js --password hunter2'), 'node app.js --password ***')
  // 不是敏感参数的不动
  assert.equal(redactCommandLine('node --port 3000'), 'node --port 3000')
  assert.equal(redactCommandLine(''), '')
})

test('从命令行里取出绝对路径', () => {
  const paths = pathsInCommandLine('node D:\\work\\shop\\dev.mjs --cwd E:/other/dir')
  assert.deepEqual(paths, ['D:\\work\\shop\\dev.mjs'])
})

test('归属判断按目录边界，不误判同前缀的兄弟目录', () => {
  const projects = ['D:\\work\\shop', 'D:\\work\\shop-legacy']

  assert.equal(ownerOf('node D:\\work\\shop\\dev.mjs', projects), 'D:\\work\\shop')
  assert.equal(ownerOf('node D:\\work\\shop-legacy\\dev.mjs', projects), 'D:\\work\\shop-legacy')
  // 只是名字像，不是子路径
  assert.equal(ownerOf('node D:\\work\\shop2\\dev.mjs', projects), null)
})

test('嵌套项目取更具体的那个', () => {
  const projects = ['D:\\work', 'D:\\work\\shop']
  assert.equal(ownerOf('node D:\\work\\shop\\dev.mjs', projects), 'D:\\work\\shop')
})

test('大小写不同的路径也能对上', () => {
  assert.equal(ownerOf('node d:\\WORK\\Shop\\dev.mjs', ['D:\\work\\shop']), 'D:\\work\\shop')
})

test('countDescendants 只数后代，不含自己', () => {
  const tree = buildProcessTree(
    [port(3, [3000]), port(4, [3001])],
    [flat(1, 0), flat(2, 1), flat(3, 2), flat(4, 2)],
    []
  )
  assert.equal(countDescendants(tree[0]!), 3)
})

test('subtreePids 深的先、浅的后', () => {
  const tree = buildProcessTree(
    [port(3, [3000]), port(4, [3001])],
    [flat(1, 0), flat(2, 1), flat(3, 2), flat(4, 2)],
    []
  )

  // 从 2 开始：后代 3、4 必须先于 2 被结束
  const order = subtreePids(tree, 2)
  assert.deepEqual(order, [3, 4, 2])
  assert.equal(order.indexOf(1), -1)
})

test('subtreePids 对不存在的 PID 退回自己', () => {
  const tree = buildProcessTree([port(1, [80])], [flat(1, 0)], [])
  assert.deepEqual(subtreePids(tree, 999), [999])
})
