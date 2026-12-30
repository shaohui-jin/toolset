import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzePath, parseWhereOutput, splitPathList } from '../../src/main/path-health.ts'

test('splitPathList：分号分隔，去空白、包裹引号与空项', () => {
  assert.deepEqual(splitPathList('C:\\a;"C:\\b c";; "C:\\d" ;'), ['C:\\a', 'C:\\b c', 'C:\\d'])
  assert.deepEqual(splitPathList(''), [])
})

test('analyzePath：标记失效目录与大小写不敏感的重复项', () => {
  const entries = analyzePath(
    'C:\\nodejs;C:\\gone;c:\\NODEJS;C:\\git',
    (path) => path.toLowerCase() !== 'c:\\gone'
  )
  assert.deepEqual(entries, [
    { path: 'C:\\nodejs', exists: true, duplicate: false },
    { path: 'C:\\gone', exists: false, duplicate: false },
    { path: 'c:\\NODEJS', exists: true, duplicate: true },
    { path: 'C:\\git', exists: true, duplicate: false }
  ])
})

test('parseWhereOutput：去空行去重并保持顺序（首行生效）', () => {
  const out = parseWhereOutput('C:\\a\\node.exe\r\n\r\nC:\\b\\node.exe\nc:\\A\\NODE.EXE\n')
  assert.deepEqual(out, ['C:\\a\\node.exe', 'C:\\b\\node.exe'])
})
