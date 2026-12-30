import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetTailStamps, tailFile } from '../../src/main/data-tail.ts'

test('tailFile：首次读取、没变不重复读、追加后重读', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-tail-'))
  try {
    resetTailStamps()
    const file = join(root, 'app.log')
    writeFileSync(file, 'INFO a\n', 'utf8')
    const first = await tailFile(file)
    assert.equal(first.changed, true)
    assert.equal(first.file?.content, 'INFO a\n')
    assert.equal(first.file?.name, 'app.log')
    assert.equal(first.file?.path, file)

    const same = await tailFile(file)
    assert.deepEqual(same, { changed: false, file: null })

    appendFileSync(file, 'ERROR b\n', 'utf8')
    const next = await tailFile(file)
    assert.equal(next.changed, true)
    assert.equal(next.file?.content, 'INFO a\nERROR b\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('tailFile：无效路径报错', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-tail-'))
  try {
    await assert.rejects(() => tailFile(''), /缺少文件路径/)
    await assert.rejects(() => tailFile(123), /缺少文件路径/)
    await assert.rejects(() => tailFile(join(root, 'nope.log')), /不存在/)
    await assert.rejects(() => tailFile(root), /不存在或已被移动/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
