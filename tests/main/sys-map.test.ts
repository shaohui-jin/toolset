/**
 * PID 映射的测试。
 *
 * 重点是「一个 PID 多服务」这个真实情形：
 * 实测本机 RpcSs 与 RpcEptMapper 共用 PID 1276，
 * KeyIso / SamSs / VaultSvc 共用 PID 1040。
 * 映射实现如果把这里当成一对一，界面就会漏显示服务。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPidMap,
  portLabel,
  portsOf,
  serviceLabel,
  servicesOf
} from '../../src/main/sys-map.ts'

test('基本映射：端口与服务各归各位', () => {
  const map = buildPidMap(
    [{ pid: 4410, ports: [3306] }],
    [{ pid: 4410, name: 'MySQL80', display: 'MySQL 8.0' }]
  )

  assert.deepEqual(portsOf(map, 4410), [3306])
  assert.deepEqual(servicesOf(map, 4410), [{ name: 'MySQL80', display: 'MySQL 8.0' }])
})

test('一个 PID 对应多个服务时全部保留', () => {
  const map = buildPidMap(
    [{ pid: 1040, ports: [49664] }],
    [
      { pid: 1040, name: 'KeyIso', display: 'CNG Key Isolation' },
      { pid: 1040, name: 'SamSs', display: 'Security Accounts Manager' },
      { pid: 1040, name: 'VaultSvc', display: 'Credential Manager' }
    ]
  )

  const list = servicesOf(map, 1040)
  assert.equal(list.length, 3)
  assert.deepEqual(
    list.map((item) => item.name),
    ['KeyIso', 'SamSs', 'VaultSvc']
  )
})

test('一个 PID 占多个端口时合并并排序', () => {
  const map = buildPidMap([{ pid: 100, ports: [8080, 3000, 5173] }], [])
  assert.deepEqual(portsOf(map, 100), [3000, 5173, 8080])
})

test('同一 PID 分多条记录传进来时合并端口', () => {
  const map = buildPidMap(
    [
      { pid: 100, ports: [3000] },
      { pid: 100, ports: [8080] }
    ],
    []
  )
  assert.deepEqual(portsOf(map, 100), [3000, 8080])
})

test('PID 为 0 的服务被忽略（未运行的服务）', () => {
  const map = buildPidMap([], [{ pid: 0, name: 'NotRunning', display: 'Not Running' }])
  assert.equal(servicesOf(map, 0).length, 0)
})

test('同名服务去重', () => {
  const map = buildPidMap(
    [],
    [
      { pid: 200, name: 'Spooler', display: 'Print Spooler' },
      { pid: 200, name: 'Spooler', display: 'Print Spooler' }
    ]
  )
  assert.equal(servicesOf(map, 200).length, 1)
})

test('没有对应服务时返回空数组而不是 null', () => {
  const map = buildPidMap([{ pid: 999, ports: [1234] }], [])
  assert.deepEqual(servicesOf(map, 999), [])
  assert.equal(serviceLabel(map, 999), null)
})

test('端口标签', () => {
  const map = buildPidMap([{ pid: 100, ports: [3000, 8080] }], [])
  assert.equal(portLabel(map, 100), '3000, 8080')
  assert.equal(portLabel(map, 999), null)
})

test('服务标签：单个直接显示名字', () => {
  const map = buildPidMap([], [{ pid: 100, name: 'MySQL80', display: 'MySQL 8.0' }])
  assert.equal(serviceLabel(map, 100), 'MySQL80')
})

test('服务标签：两个用顿号连接', () => {
  const map = buildPidMap(
    [],
    [
      { pid: 100, name: 'A', display: 'A' },
      { pid: 100, name: 'B', display: 'B' }
    ]
  )
  assert.equal(serviceLabel(map, 100), 'A、B')
})

test('服务标签：超过两个时截断并给出总数', () => {
  const map = buildPidMap(
    [],
    [
      { pid: 100, name: 'A', display: 'A' },
      { pid: 100, name: 'B', display: 'B' },
      { pid: 100, name: 'C', display: 'C' },
      { pid: 100, name: 'D', display: 'D' }
    ]
  )
  assert.equal(serviceLabel(map, 100), 'A、B 等 4 个')
})

test('空输入不抛错', () => {
  const map = buildPidMap([], [])
  assert.equal(map.portsByPid.size, 0)
  assert.equal(map.servicesByPid.size, 0)
})

test('端口为空的监听记录被忽略', () => {
  const map = buildPidMap([{ pid: 100, ports: [] }], [])
  assert.equal(map.portsByPid.has(100), false)
})
